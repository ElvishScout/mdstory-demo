import { Asset, CompiledStory, compileStory, injectTemplateData, parseStorySource } from "@elvishscout/mdstory";
import defaultUrl from "@elvishscout/mdstory/templates/default/dist/index.html?url";
import visualNovelUrl from "@elvishscout/mdstory/templates/visual-novel/dist/index.html?url";

/** Templates the preview can render with; `name` is persisted, `label` is shown. */
export const templates = [
  { name: "default", label: "Default", url: defaultUrl },
  { name: "visual-novel", label: "Visual Novel", url: visualNovelUrl },
];

export type PreviewResult = {
  previewUrl: string;
  downloadUrl: string;
  downloadName: string;
  /** Revoke all object URLs created during the build. */
  dispose: () => void;
};

const compileTemplate = (template: string) => {
  return (compiledStory: CompiledStory, assets: Record<string, Asset>, options?: Record<string, unknown>) => {
    compiledStory = structuredClone(compiledStory);

    const assetEntries = Object.entries(assets);
    if (assetEntries.length) {
      compiledStory.metadata ??= {};
      compiledStory.metadata.assets ??= {};
      for (const [key, value] of assetEntries) {
        compiledStory.metadata.assets[key] = value;
      }
    }

    const html = injectTemplateData(template, { compiledStory, options, debug: true });
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    return url;
  };
};

const templateCache = new Map<string, Promise<string>>();

/** Template HTML is fetched once per URL; a failed fetch is not cached. */
const fetchTemplate = (url: string) => {
  let promise = templateCache.get(url);
  if (!promise) {
    promise = fetch(url).then((response) => response.text());
    promise.catch(() => templateCache.delete(url));
    templateCache.set(url, promise);
  }
  return promise;
};

export const buildPreview = async (
  source: string,
  fileAssets: Record<string, File>,
  templateName: string = templates[0].name,
): Promise<PreviewResult> => {
  const compiledStory = compileStory(await parseStorySource(source), { format: "html" });
  const title = compiledStory.metadata?.title ?? "story";
  const { url } = templates.find(({ name }) => name === templateName) ?? templates[0];
  const template = compileTemplate(await fetchTemplate(url));

  const urls: string[] = [];
  const previewAssets: Record<string, Asset> = {};
  const downloadAssets: Record<string, Asset> = {};

  for (const alias in fileAssets) {
    const file = fileAssets[alias];
    const mime = file.type;
    const previewAssetUrl = URL.createObjectURL(file);
    const downloadAssetUrl = await new Promise<string>((resolve) => {
      const fileReader = new FileReader();
      fileReader.onload = () => {
        resolve(fileReader.result as string);
      };
      fileReader.readAsDataURL(file);
    });
    previewAssets[alias] = { url: previewAssetUrl, mime };
    downloadAssets[alias] = { url: downloadAssetUrl, mime };
    urls.push(previewAssetUrl);
  }

  const previewUrl = template(compiledStory, previewAssets, { debug: true });
  const downloadUrl = template(compiledStory, downloadAssets);
  urls.push(previewUrl, downloadUrl);

  return {
    previewUrl,
    downloadUrl,
    downloadName: `${title}.html`,
    dispose: () => {
      for (const url of urls) {
        URL.revokeObjectURL(url);
      }
    },
  };
};
