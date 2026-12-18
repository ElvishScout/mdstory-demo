import { KeyValueStorage } from "./kvstore";

const kvStore = new KeyValueStorage();

export const save = async ({
  source,
  fileAssets,
  template,
}: {
  source: string;
  fileAssets: Record<string, File>;
  template: string;
}) => {
  await kvStore.set("source", source);
  await kvStore.set("assets", fileAssets);
  await kvStore.set("template", template);
};

export const load = async () => {
  // null means nothing was ever stored; an empty string is real content.
  const source = await kvStore.get<string>("source");
  const fileAssets = (await kvStore.get<Record<string, File>>("assets")) ?? {};
  // null means no template was ever chosen; the caller picks its default.
  const template = await kvStore.get<string>("template");
  return { source, fileAssets, template };
};
