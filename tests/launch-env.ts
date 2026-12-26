// Startup controls read the launch once, during synchronous extension registration.
export function withLaunchEnv(overrides: NodeJS.ProcessEnv, register: () => void) {
  const previous = process.env;
  const { PI_CONTEXT_PRESET, PI_CONTEXT_FINGERPRINT, ...env } = previous;
  try {
    process.env = { ...env, ...overrides };
    register();
  } finally {
    process.env = previous;
  }
}
