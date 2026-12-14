/**
 * Which sign-in controls a workspace offers, derived from its enabled auth methods. The API enforces the same
 * rules independently — this only decides what to RENDER, so a user is never shown something that can't work.
 */
export interface SignInOptions {
  emailPassword: boolean;
  emailCode: boolean;
  phonePassword: boolean;
  phoneCode: boolean;
}

export function resolveSignInOptions(
  enabledAuthMethods: string[],
  phoneCodeChannel: string | null | undefined,
  codeLoginAvailable: boolean | undefined,
): SignInOptions {
  const has = (m: string) => enabledAuthMethods.includes(m);
  return {
    emailPassword: has("email_password"),
    // Codes need the server's code-signing key; phone codes also need a delivery channel that can send right now.
    emailCode: has("email_code") && codeLoginAvailable === true,
    phonePassword: has("phone_password"),
    phoneCode: has("phone_code") && codeLoginAvailable === true && Boolean(phoneCodeChannel),
  };
}

export function hasAnyFirstPartyOption(o: SignInOptions): boolean {
  return o.emailPassword || o.emailCode || o.phonePassword || o.phoneCode;
}
