// Serves the latest GEX data from Cloudflare KV. The gex-dashboard project uploads it; each view has one key that is overwritten.
const VIEWS = ["intraday", "eod"];

export async function onRequestGet({ params, request, env }) {
	const { value, metadata } = VIEWS.includes(params.view)
		? await env.GEX.getWithMetadata(params.view, { type: "stream" })
		: {};
	if (!value) {
		return Response.json({ error: "No data." }, { status: 404, headers: { "Cache-Control": "no-store" } });
	}

	// The browser keeps its copy and asks again with this tag, so unchanged data is not downloaded twice.
	const tag = metadata?.asof ?? "";
	const headers = { "Content-Type": "application/json", "Cache-Control": "no-cache", ETag: `"${tag}"` };
	if (tag && request.headers.get("If-None-Match")?.includes(`"${tag}"`)) {
		await value.cancel();
		return new Response(null, { status: 304, headers });
	}
	return new Response(value, { headers });
}
