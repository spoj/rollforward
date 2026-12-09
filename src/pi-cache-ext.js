// Keep Anthropic's prompt-cache breakpoint ahead of Pi's per-instance <cwd> tail so
// prompt.md, company AGENTS.md, and skills share one cache prefix across instances.
export default function (pi) {
  pi.on('before_provider_request', (event, ctx) => {
    const payload = event.payload;
    if (!payload || !Array.isArray(payload.system) || payload.system.length !== 1) return;
    const block = payload.system[0];
    const cwd = ctx.cwd?.replace(/\\/g, '/');
    if (!cwd || block?.type !== 'text' || typeof block.text !== 'string' || !block.cache_control) return;
    const tail = `\n\n<cwd>\n${cwd}\n</cwd>`;
    if (block.text.length <= tail.length || !block.text.endsWith(tail)) return;
    return {
      ...payload,
      system: [
        { type: 'text', text: block.text.slice(0, -tail.length), cache_control: { ...block.cache_control } },
        { type: 'text', text: tail.slice(2) },
      ],
    };
  });
}
