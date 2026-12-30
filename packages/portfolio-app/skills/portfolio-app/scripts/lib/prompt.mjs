// One hidden line from the terminal: nothing typed or pasted is written back.

/**
 * Asks `question` and answers with the line, without echoing it. Only from a terminal: a value
 * that could be piped in could also come from a file or a command line.
 */
export function readHidden(question, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return Promise.reject(new Error("this command asks for a key at a hidden prompt: run it in a terminal yourself, with nothing piped into it"));
  }
  return new Promise((resolve, reject) => {
    let line = "";
    const end = (settle, value) => {
      input.removeListener("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      settle(value);
    };
    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return end(resolve, line.trim());
        if (ch === "\u0003") return end(reject, new Error("stopped at the prompt: nothing was changed"));
        if (ch === "\u007f" || ch === "\b") line = line.slice(0, -1);
        else line += ch;
      }
    };
    input.setEncoding("utf8");
    input.setRawMode(true);
    output.write(question);
    input.on("data", onData);
    input.resume();
  });
}
