// Imported first by the tests that run the engine's MFA gate: the gate and the cookie's secret are read when their modules load, so the
// values a test needs are set here, before any of them does. With the gate on (its default) and a secret for Studio to send.
process.env.MFA_ENABLED = 'true';
process.env.MFA_COOKIE_SECRET = 'a-cookie-secret-made-for-the-test';
process.env.WEBX_INTERNAL_SECRET = 'an-internal-secret-made-for-the-test';
export const INTERNAL_SECRET = process.env.WEBX_INTERNAL_SECRET;
