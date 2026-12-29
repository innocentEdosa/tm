import { buildServer } from "./server";
import { startTnaScheduler } from "./tna/tna-scheduler";
import { startVideoWorker } from "./ai/video/video-worker";

const PORT = parseInt(process.env.PORT ?? "3001", 10);

buildServer()
  .then((server) => {
    server.listen({ port: PORT, host: "0.0.0.0" }, (err) => {
      if (err) {
        server.log.error(err);
        process.exit(1);
      }
      startTnaScheduler(server);
      startVideoWorker(server);
    });
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
