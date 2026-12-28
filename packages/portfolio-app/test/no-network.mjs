// Preloaded (NODE_OPTIONS --import) into the tool when a test runs it as a child process:
// any request it tries to make fails here, loudly, instead of leaving the machine.
globalThis.fetch = async (url) => {
  throw new Error(`network is off in tests: ${String(url).split("?")[0]}`);
};
