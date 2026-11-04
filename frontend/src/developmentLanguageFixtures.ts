// Imported only behind import.meta.env.DEV; fixture strings never enter production bundles.
const translations = import.meta.glob("./fixtures/translations/*.yaml", { query: "?raw", import: "default" });
export async function loadDevelopmentTranslation(filename: string): Promise<string> {
  const load = translations[`./fixtures/${filename}`];
  if (!load) throw new Error("Included existing translation is unavailable. Load a matching YAML file.");
  return (await load()) as string;
}
