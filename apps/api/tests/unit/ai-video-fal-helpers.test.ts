import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { mp3DurationSeconds } from "../../src/ai/video/mp3-duration";
import { estimateSpeechSeconds, splitScriptIntoSegments, toSpokenText } from "../../src/ai/video/script-segments";
import { FAL_VIDEO_MODELS, VIDEO_STYLES, buildScenePrompt, getFalVideoModel, getVideoStyle } from "../../src/ai/video/fal-models";
import { parseVideoLookPool } from "../../src/ai/video/video-settings";
import { __setJwksFetcherForTesting, verifyFalWebhook, type FalClient, type FalRequestRef } from "../../src/ai/video/fal-client";
import { advanceFalJob, prepareFalRetry, type FalPipelineState } from "../../src/ai/video/fal-pipeline";

/** A silent MPEG-1 Layer III, 128 kbps, 44.1 kHz stream: every frame is 417 bytes and 1152 samples. */
function fakeMp3(frames: number): Buffer {
  const frame = Buffer.alloc(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

describe("mp3DurationSeconds", () => {
  it("measures a constant-bitrate stream from its frame headers", () => {
    const seconds = mp3DurationSeconds(fakeMp3(100));
    expect(seconds).toBeCloseTo((100 * 1152) / 44100, 3);
  });
  it("skips an ID3v2 tag and returns null for non-audio", () => {
    const tag = Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x0a", "latin1"), Buffer.alloc(10)]);
    expect(mp3DurationSeconds(Buffer.concat([tag, fakeMp3(10)]))).toBeCloseTo((10 * 1152) / 44100, 3);
    expect(mp3DurationSeconds(Buffer.from("not audio at all"))).toBeNull();
  });
});

describe("script segmenting", () => {
  it("turns editor markup into speakable text", () => {
    expect(toSpokenText("<p>Hello **world** [pause] this is <em>fine</em>.</p><p>Second&nbsp;line</p>")).toBe("Hello world ... this is fine .\nSecond line");
  });
  it("splits on sentences, keeps segments under the limit, and loses no words", () => {
    const sentence = "This is a sentence with exactly ten words in it okay. ";
    const script = sentence.repeat(30);
    const segments = splitScriptIntoSegments(script, 20);
    expect(segments.length).toBeGreaterThan(3);
    for (const s of segments) expect(estimateSpeechSeconds(s)).toBeLessThanOrEqual(20.5);
    expect(segments.join(" ").split(/\s+/).length).toBe(script.trim().split(/\s+/).length);
  });
  it("splits a single over-long sentence on clauses and then words", () => {
    const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ") + ".";
    const segments = splitScriptIntoSegments(long, 10);
    for (const s of segments) expect(s.split(/\s+/).length).toBeLessThanOrEqual(26);
    expect(segments.join(" ").split(/\s+/).length).toBe(200);
  });
  it("returns nothing for an empty script", () => {
    expect(splitScriptIntoSegments("<p>  </p>", 20)).toEqual([]);
  });
});

describe("video look pool", () => {
  it("accepts known art styles with a voice and ignores everything else (e.g. an old talking-head pool)", () => {
    expect(parseVideoLookPool("flat-vector:Rachel, watercolor:George , nope:Rachel, https://cdn.example.com/a.png:Rachel, look123:voice9, whiteboard")).toEqual([
      { styleId: "flat-vector", voiceId: "Rachel" },
      { styleId: "watercolor", voiceId: "George" },
    ]);
    expect(parseVideoLookPool(undefined)).toEqual([]);
  });
});

describe("fal model catalog", () => {
  it("offers only illustrated/animated models — no talking-head avatar models", () => {
    expect(FAL_VIDEO_MODELS.map((m) => m.id)).toEqual(["minimax-h3-max-turbo", "minimax-h3-max-turbo-480p", "kling-2.5-turbo", "hailuo-2.3"]);
    for (const model of FAL_VIDEO_MODELS) {
      const input = model.buildClipInput({ prompt: "p", imageUrl: "https://i/x.png", audioUrl: "https://a/x.mp3", audioSeconds: 7.2, seed: 5 });
      expect(input.prompt).toBe("p");
      if (model.recipe === "image-to-video") expect(input.image_url).toBe("https://i/x.png");
      else expect(input.target_audio_url).toBe("https://a/x.mp3");
      expect(model.extractVideoUrl({ video: { url: "https://v/out.mp4" } })).toBe("https://v/out.mp4");
      expect(model.extractVideoUrl({})).toBeNull();
      expect(model.estimateClipCostUsd(7)).toBeGreaterThan(0);
    }
  });
  it("sizes each model's clip to the narration and stays within its limits", () => {
    const h3 = getFalVideoModel("minimax-h3-max-turbo")!;
    expect(h3.maxSegmentSeconds).toBeLessThanOrEqual(14);
    expect(h3.buildClipInput({ prompt: "p", audioUrl: "a", audioSeconds: 1, seed: 1 }).duration).toBe(2);
    expect(h3.buildClipInput({ prompt: "p", audioUrl: "a", audioSeconds: 6.1, seed: 1 }).duration).toBe(7);
    const low = getFalVideoModel("minimax-h3-max-turbo-480p")!;
    expect(low.buildClipInput({ prompt: "p", audioUrl: "a", audioSeconds: 4, seed: 1 }).resolution).toBe("480P");
    expect(h3.buildClipInput({ prompt: "p", audioUrl: "a", audioSeconds: 4, seed: 1 }).resolution).toBe("768P");
    expect(low.estimateClipCostUsd(10)).toBeCloseTo(0.25, 5);
    expect(h3.estimateClipCostUsd(10)).toBeCloseTo(0.4, 5);
    expect(getFalVideoModel("kling-2.5-turbo")!.buildClipInput({ prompt: "p", imageUrl: "i", audioUrl: "a", audioSeconds: 4, seed: 1 }).duration).toBe("5");
    expect(getFalVideoModel("kling-2.5-turbo")!.buildClipInput({ prompt: "p", imageUrl: "i", audioUrl: "a", audioSeconds: 8, seed: 1 }).duration).toBe("10");
    expect(getFalVideoModel("hailuo-2.3")!.buildClipInput({ prompt: "p", imageUrl: "i", audioUrl: "a", audioSeconds: 8, seed: 1 }).duration).toBe("10");
  });
  it("combines the course art style with the scene and always forbids on-screen text", () => {
    const prompt = buildScenePrompt(getVideoStyle("watercolor")!, "A nurse greets a patient in a bright clinic");
    expect(prompt).toContain(getVideoStyle("watercolor")!.prompt);
    expect(prompt).toContain("A nurse greets a patient in a bright clinic.");
    expect(prompt).toContain("No text");
    expect(VIDEO_STYLES.length).toBeGreaterThanOrEqual(5);
  });
});

describe("verifyFalWebhook", () => {
  it("accepts a correctly signed, fresh request and rejects tampering and stale timestamps", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
    __setJwksFetcherForTesting(async () => [jwk]);
    const body = Buffer.from(JSON.stringify({ status: "OK" }));
    const now = new Date();
    const timestamp = String(Math.floor(now.getTime() / 1000));
    const message = ["req-1", "user-1", timestamp, createHash("sha256").update(body).digest("hex")].join("\n");
    const signature = sign(null, Buffer.from(message), privateKey).toString("hex");
    const headers = { "x-fal-webhook-request-id": "req-1", "x-fal-webhook-user-id": "user-1", "x-fal-webhook-timestamp": timestamp, "x-fal-webhook-signature": signature };

    expect(await verifyFalWebhook(headers, body, now)).toBe(true);
    expect(await verifyFalWebhook(headers, Buffer.from("{}"), now)).toBe(false);
    expect(await verifyFalWebhook({ ...headers, "x-fal-webhook-request-id": "other" }, body, now)).toBe(false);
    expect(await verifyFalWebhook(headers, body, new Date(now.getTime() + 10 * 60 * 1000))).toBe(false);
    expect(await verifyFalWebhook({}, body, now)).toBe(false);
  });
});

/** Completes every request on the first status check. */
class InstantFal implements FalClient {
  submitted: { endpoint: string; input: Record<string, unknown> }[] = [];
  failEndpoints = new Set<string>();
  isConfigured() {
    return true;
  }
  async submit(endpoint: string, input: Record<string, unknown>): Promise<FalRequestRef> {
    this.submitted.push({ endpoint, input });
    const id = `${endpoint}#${this.submitted.length}`;
    return { requestId: id, statusUrl: id, responseUrl: id };
  }
  async status() {
    return { state: "completed" as const };
  }
  async result(ref: FalRequestRef) {
    const endpoint = ref.requestId.split("#")[0];
    if (this.failEndpoints.has(endpoint)) return { ok: false as const, message: "model exploded", retryable: false };
    if (endpoint.includes("elevenlabs")) return { ok: true as const, output: { audio: { url: `https://fal.test/${encodeURIComponent(ref.requestId)}.mp3` } } };
    if (endpoint.includes("flux")) return { ok: true as const, output: { images: [{ url: `https://fal.test/${encodeURIComponent(ref.requestId)}.jpg` }] } };
    return { ok: true as const, output: { video: { url: `https://fal.test/${encodeURIComponent(ref.requestId)}.mp4` } } };
  }
  count(fragment: string) {
    return this.submitted.filter((s) => s.endpoint.includes(fragment)).length;
  }
}

const planScenes = async (segments: string[]) => ({ visualPrompts: segments.map((_, i) => `Scene ${i + 1} picture`) });

async function runToCompletion(client: FalClient, script: string, measure: (url: string) => Promise<number | null>, opts: { modelId?: string; state?: FalPipelineState | null; planner?: typeof planScenes } = {}) {
  const model = getFalVideoModel(opts.modelId ?? "minimax-h3-max-turbo")!;
  let current = opts.state ?? null;
  let cost = 0;
  for (let i = 0; i < 30; i++) {
    const outcome = await advanceFalJob({ script, styleId: "flat-vector", voice: "Rachel", seed: 7, state: current, model, client, maxParallelClips: 2, planScenes: opts.planner ?? planScenes, measureAudioSeconds: measure });
    current = outcome.state;
    cost += outcome.costDeltaUsd;
    if (outcome.result) return { outcome, cost, state: current };
  }
  throw new Error("pipeline did not finish");
}

describe("advanceFalJob (illustrated scenes)", () => {
  const script = "This sentence has exactly ten words in it okay. ".repeat(40);

  it("text-to-video model: voices each scene, animates it with the narration pinned, merges in order", async () => {
    const client = new InstantFal();
    const { outcome, cost, state } = await runToCompletion(client, script, async () => 8);
    expect(outcome.result).toMatchObject({ kind: "finished" });
    const clips = client.submitted.filter((s) => s.endpoint.startsWith("minimax/"));
    expect(clips.length).toBeGreaterThan(1);
    expect(client.count("flux")).toBe(0); // no separate still for this recipe
    expect(client.count("merge-audio-video")).toBe(0);
    expect(client.count("merge-videos")).toBe(1);
    // Each clip carries the shared art style, its own scene description, and its own narration.
    expect(clips[0].input.prompt).toContain(getVideoStyle("flat-vector")!.prompt);
    expect(clips[0].input.prompt).toContain("Scene 1 picture");
    expect(String(clips[0].input.target_audio_url)).toContain("elevenlabs");
    expect(clips.every((c) => c.input.seed === 7)).toBe(true);
    const merged = client.submitted.find((s) => s.endpoint.includes("merge-videos"))!.input.video_urls as string[];
    expect(merged).toHaveLength(clips.length);
    expect(state.scenes!.map((s) => s.visualPrompt)[1]).toBe("Scene 2 picture");
    expect(cost).toBeGreaterThan(0);
  });

  it("image-to-video model: draws a still, animates it, lays the narration over it, then merges", async () => {
    const client = new InstantFal();
    const { outcome } = await runToCompletion(client, script, async () => 8, { modelId: "hailuo-2.3" });
    expect(outcome.result).toMatchObject({ kind: "finished" });
    const scenes = client.count("flux");
    expect(scenes).toBeGreaterThan(1);
    expect(client.count("hailuo")).toBe(scenes);
    expect(client.count("merge-audio-video")).toBe(scenes);
    const clip = client.submitted.find((s) => s.endpoint.includes("hailuo"))!;
    expect(String(clip.input.image_url)).toContain("flux");
    expect(clip.input.audio_url).toBeUndefined();
    const mux = client.submitted.find((s) => s.endpoint.includes("merge-audio-video"))!;
    expect(mux.input).toMatchObject({ video_fill: "freeze" });
    expect(String(mux.input.video_url)).toContain("hailuo");
    expect(String(mux.input.audio_url)).toContain("elevenlabs");
  });

  it("falls back to a plain prompt when the AI can't plan the scenes", async () => {
    const client = new InstantFal();
    const { state } = await runToCompletion(client, script, async () => 8, {
      planner: async () => {
        throw new Error("AI offline");
      },
    });
    expect(state.scenes![0].visualPrompt).toContain("An illustrated scene that visualizes this idea:");
  });

  it("splits a scene whose real narration runs longer than the model can animate", async () => {
    const client = new InstantFal();
    let first = true;
    const { state } = await runToCompletion(client, "Short script that is one segment only. Second sentence follows here for splitting.", async () => {
      if (first) {
        first = false;
        return 40; // longer than a 13 s clip
      }
      return 6;
    });
    expect(state.resplits).toBe(1);
    expect(state.scenes!.length).toBeGreaterThanOrEqual(2);
    expect(new Set(state.scenes!.map((s) => s.visualPrompt)).size).toBe(1); // halves keep the scene's picture
  });

  it("fails only after in-flight work lands, and a retry keeps the narration and re-runs just the failed step", async () => {
    const client = new InstantFal();
    client.failEndpoints.add("minimax/h3-max-turbo/text-to-video");
    const failed = await runToCompletion(client, script, async () => 8);
    expect(failed.outcome.result).toMatchObject({ kind: "failed", message: expect.stringContaining("model exploded") });
    const ttsBefore = client.count("elevenlabs");

    client.failEndpoints.clear();
    const retried = await runToCompletion(client, script, async () => 8, { state: prepareFalRetry(failed.state) });
    expect(retried.outcome.result).toMatchObject({ kind: "finished" });
    expect(client.count("elevenlabs")).toBe(ttsBefore); // narration was not voiced (or paid for) again
  });

  it("fails clearly when the script has nothing to say", async () => {
    const { outcome } = await runToCompletion(new InstantFal(), "<p> </p>", async () => 5);
    expect(outcome.result).toMatchObject({ kind: "failed" });
  });
});
