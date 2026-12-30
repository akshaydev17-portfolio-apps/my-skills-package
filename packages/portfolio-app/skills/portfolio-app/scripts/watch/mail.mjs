// Sending one mail: rendered by the Jinja Worker behind RENDER, sent by the send_email binding.

/** A mail's data as indented `name: value` lines, lists with a dash. */
function readableLines(value) {
  if (Array.isArray(value)) return value.flatMap((item) => readableLines(item).map((line, i) => `${i === 0 ? "- " : "  "}${line}`));
  if (value === null || typeof value !== "object") return [String(value)];
  return Object.entries(value).flatMap(([key, held]) => {
    if (held === null) return [];
    const name = key.replaceAll("_", " ");
    return typeof held === "object" ? [`${name}:`, ...readableLines(held).map((line) => `  ${line}`)] : [`${name}: ${held}`];
  });
}

/** The mail of one `{ template, subject, data }`; a render that fails is sent as plain text, never dropped. */
export async function deliver(env, mail) {
  const message = { from: env.SENDER, to: env.RECIPIENT, subject: mail.subject };
  try {
    const res = await env.RENDER.fetch("https://render/", { method: "POST", body: JSON.stringify(mail) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    message.html = await res.text();
    message.text = `${mail.subject}\n\nOpen this mail as HTML for the steps.`;
  } catch (err) {
    message.text = `${mail.subject}\n\nThe email could not be laid out (${err.message}). What it holds:\n\n${readableLines(mail.data).join("\n")}`;
  }
  await env.EMAIL.send(message);
}
