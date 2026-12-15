// Never send provider URLs, paths or credentials to the browser.
export function GET() {
  return Response.json({
    hosted: true,
    coingecko: Boolean(process.env.COINGECKO_API_KEY),
    archive: Boolean(process.env.ALCHEMY_API_KEY || process.env.FLY_ARCHIVE_URL),
    revision: process.env.VERCEL_GIT_COMMIT_SHA,
  }, { headers: { "cache-control": "no-store" } });
}
