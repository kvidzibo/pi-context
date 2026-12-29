const launch = Symbol.for("pi-context:cli-launch");

// Startup controls read the launch once, during synchronous extension registration,
// and remember it for the process. Each simulated session needs its own.
export function withLaunchEnv(overrides: NodeJS.ProcessEnv, register: () => void) {
  const previous = process.env;
  const { PI_CONTEXT_PRESET, PI_CONTEXT_FINGERPRINT, ...env } = previous;
  try {
    process.env = { ...env, ...overrides };
    register();
  } finally {
    process.env = previous;
    Reflect.deleteProperty(process, launch);
  }
}
