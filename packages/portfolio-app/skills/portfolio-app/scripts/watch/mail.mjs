// Sending one mail: rendered by the Jinja Worker behind RENDER, sent by the send_email binding.

/** The mail of one `{ template, subject, data }`; a render that fails is sent as plain text, never dropped. */
export async function deliver(env, mail) {
  const message = { from: env.SENDER, to: env.RECIPIENT, subject: mail.subject };
  try {
    const res = await env.RENDER.fetch("https://render/", { method: "POST", body: JSON.stringify(mail) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    message.html = await res.text();
    message.text = `${mail.subject}\n\nOpen this mail as HTML for the steps.`;
  } catch (err) {
    message.text = `${mail.subject}\n\nThe email could not be laid out (${err.message}). What it holds:\n\n${JSON.stringify(mail.data, null, 2)}`;
  }
  await env.EMAIL.send(message);
}
