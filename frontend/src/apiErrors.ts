export async function apiErrorMessage(response: Response): Promise<string> {
  const fallback = [502, 503, 504].includes(response.status)
    ? `Inky is temporarily unavailable (HTTP ${response.status}). Please try again in a moment.`
    : `Request failed (HTTP ${response.status}). Please refresh the page and try again.`;
  const text = (await response.text()).trim();
  // Proxies can replace API errors with an HTML page, sometimes without the right content type.
  if (!text || response.headers.get("content-type")?.includes("text/html") || text.startsWith("<")) {
    return fallback;
  }
  try {
    const error = JSON.parse(text);
    const detail = error?.detail || error?.message;
    return typeof detail === "string" && !detail.trimStart().startsWith("<") ? detail : fallback;
  } catch {
    return response.headers.get("content-type")?.includes("json") ? fallback : text;
  }
}
