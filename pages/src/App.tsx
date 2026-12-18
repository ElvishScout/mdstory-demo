import { useRef, useState, useEffect, useCallback, ChangeEvent, KeyboardEvent, SyntheticEvent } from "react";
import { produce } from "immer";
import { LanguageDescription, LanguageSupport, indentUnit } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { javascriptLanguage } from "@codemirror/lang-javascript";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";

import { save, load } from "@/pages/lib/save-load";
import { compress, decompress } from "@/pages/lib/zip";
import exampleSource from "@/pages/lib/example.md?raw";
import { theme, highlight } from "./theme";
import { markdownHandlebars } from "./extension";
import { buildPreview, PreviewResult, templates } from "./preview";
import HelpDialog from "./HelpDialog";

type AssetEntry = {
  alias: string;
  file: File;
};

const toValidIdentifier = (name: string) => {
  const identifier = name
    .replace(/\.[^.]+$/, "")
    .replace(/[-+*/\\%^&|~=!?<>()[\]{}'"`;:,.@#$\s]/g, "_")
    .replace(/^(\p{N})/u, "_$1");
  return identifier || "asset";
};

type ViewMode = "split" | "source" | "preview";

// A single button cycles through the modes: split → source → preview → split.
const nextViewMode: Record<ViewMode, ViewMode> = { split: "source", source: "preview", preview: "split" };

export default function App() {
  const tabSizeOptions = [1, 2, 3, 4, 5, 6, 7, 8];

  const inputAssets = useRef<HTMLInputElement>(null);
  const inputArchive = useRef<HTMLInputElement>(null);
  const anchorArchive = useRef<HTMLAnchorElement>(null);
  const sourceRef = useRef("");
  const buildSeq = useRef(0);
  const viewRef = useRef<EditorView | null>(null);
  const assetListRef = useRef<AssetEntry[]>([]);
  // Mirrored so refreshPreview can read the template without being re-created
  // (and without re-triggering the debounced rebuild) on every selection.
  const templateRef = useRef(templates[0].name);

  const [assetList, setAssetList] = useState<AssetEntry[]>([]);
  const [editingAlias, setEditingAlias] = useState<number | null>(null);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("split");
  const [tabSize, setTabSize] = useState(2);
  const [wrapText, setWrapText] = useState(true);
  const [templateName, setTemplateName] = useState(templates[0].name);
  const [loaded, setLoaded] = useState(false);
  const [source, setSource] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewStale, setPreviewStale] = useState(true);

  const addAssetFiles = (files: File[]): AssetEntry[] => {
    const used = new Set(assetListRef.current.map((entry) => entry.alias));
    const newAssets = files.map((file): AssetEntry => {
      let alias = toValidIdentifier(file.name);
      if (used.has(alias)) {
        let suffix = 2;
        while (used.has(`${alias}_${suffix}`)) {
          suffix++;
        }
        alias = `${alias}_${suffix}`;
      }
      used.add(alias);
      return { alias, file };
    });
    const next = [...assetListRef.current, ...newAssets];
    assetListRef.current = next;
    setAssetList(next);
    return newAssets;
  };

  const insertAssetEmbeds = (files: File[], pos: number | null) => {
    const view = viewRef.current;
    if (!view || files.length === 0) {
      return;
    }
    const newAssets = addAssetFiles(files);
    const text = newAssets.map(({ alias }) => `{{embed ${alias}}}`).join("\n");
    const at = pos ?? view.state.selection.main.head;
    view.dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
    });
    view.focus();
  };

  const extensions = [
    theme,
    highlight,
    indentUnit.of(" ".repeat(tabSize)),
    wrapText ? EditorView.lineWrapping : [],
    EditorView.domEventHandlers({
      drop(event, view) {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length === 0) {
          return;
        }
        event.preventDefault();
        insertAssetEmbeds(files, view.posAtCoords({ x: event.clientX, y: event.clientY }));
        return true;
      },
      paste(event, view) {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length === 0) {
          return;
        }
        event.preventDefault();
        insertAssetEmbeds(files, view.state.selection.main.head);
        return true;
      },
    }),
    yamlFrontmatter({
      content: markdown({
        codeLanguages: [
          LanguageDescription.of({
            name: "javascript",
            alias: ["js"],
            extensions: [".js", ".cjs", ".mjs"],
            support: new LanguageSupport(javascriptLanguage),
          }),
        ],
        extensions: [markdownHandlebars],
      }),
    }),
  ];

  useEffect(() => {
    load()
      .then(({ source: stored, fileAssets, template }) => {
        // Seed the example story only when nothing was ever stored; an empty
        // string counts as real content (the user cleared the editor).
        const source = stored ?? exampleSource;
        const assetList = Object.entries(fileAssets).map(([alias, file]) => ({
          alias,
          file,
        }));
        // A stored name may be gone after a package update; fall back to default.
        const templateName = template !== null && templates.some(({ name }) => name === template) ? template : templates[0].name;
        sourceRef.current = source;
        templateRef.current = templateName;
        setSource(source);
        setAssetList(assetList);
        setTemplateName(templateName);
      })
      .finally(() => setLoaded(true));
  }, []);

  // Keep a synchronous mirror of the asset list for handlers that run
  // outside React's render cycle (editor drop/paste).
  useEffect(() => {
    assetListRef.current = assetList;
  }, [assetList]);

  const refreshPreview = useCallback(async () => {
    const seq = ++buildSeq.current;
    const fileAssets = Object.fromEntries(assetList.map(({ alias, file }) => [alias, file]));
    const template = templateRef.current;

    if (sourceRef.current.trim() === "") {
      setPreview(null);
      setPreviewError("");
      setPreviewStale(false);
      void save({ source: sourceRef.current, fileAssets, template });
      return;
    }

    try {
      const result = await buildPreview(sourceRef.current, fileAssets, template);
      if (seq !== buildSeq.current) {
        result.dispose();
        return;
      }
      setPreview((old) => {
        old?.dispose();
        return result;
      });
      setPreviewError("");
    } catch (err) {
      if (seq === buildSeq.current) {
        setPreviewError("Error: " + (err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (seq === buildSeq.current) {
        setPreviewStale(false);
      }
    }
    void save({ source: sourceRef.current, fileAssets, template });
  }, [assetList]);

  // Rebuild the preview (debounced) whenever the source or assets change.
  // Nothing is built or saved before the stored state is loaded, otherwise the
  // empty editor would overwrite it.
  useEffect(() => {
    if (!loaded) {
      return;
    }
    setPreviewStale(true);
    const timer = setTimeout(() => void refreshPreview(), 800);
    return () => clearTimeout(timer);
  }, [loaded, source, assetList, refreshPreview]);

  const handleSelectTemplateChange = (ev: ChangeEvent<HTMLSelectElement>) => {
    const name = ev.currentTarget.value;
    templateRef.current = name;
    setTemplateName(name);
    // Switching templates rebuilds immediately instead of waiting for the debounce.
    setPreviewStale(true);
    void refreshPreview();
  };

  const handleInputAssetsChange = (ev: ChangeEvent<HTMLInputElement>) => {
    const target = ev.currentTarget;
    if (!target.files) {
      return;
    }
    addAssetFiles(Array.from(target.files));
    target.value = "";
  };

  const handleInputAliasDoubleClick = (i: number) => {
    setEditingAlias(i);
  };

  const finalizeAlias = (i: number) => {
    setEditingAlias(null);
    setAssetList(
      produce((draft) => {
        const entry = draft[i];
        const taken = new Set(draft.filter((_, j) => j !== i).map((other) => other.alias));
        if (taken.has(entry.alias)) {
          let suffix = 2;
          while (taken.has(`${entry.alias}_${suffix}`)) {
            suffix++;
          }
          entry.alias = `${entry.alias}_${suffix}`;
        }
      }),
    );
  };

  const handleInputAliasKeyDown = (i: number, ev: KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === "Enter") {
      finalizeAlias(i);
    }
  };

  const handleInputAliasBlur = (i: number) => {
    finalizeAlias(i);
  };

  const handleInputAliasChange = (i: number, ev: ChangeEvent<HTMLInputElement>) => {
    const value = ev.currentTarget.value;
    setAssetList(
      produce((draft) => {
        draft[i].alias = value;
      }),
    );
  };

  const handleButtonDeleteClick = (i: number) => {
    setAssetList(
      produce((draft) => {
        draft.splice(i, 1);
      }),
    );
  };

  const handleInputArchiveChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const target = ev.currentTarget;
    const file = target.files?.[0];
    if (!file) {
      return;
    }
    const { source, fileAssets } = await decompress(file);
    const assetList = Object.entries(fileAssets).map(([alias, file]) => ({
      alias,
      file,
    }));
    sourceRef.current = source;
    setSource(source);
    setAssetList(assetList);
    target.value = "";
  };

  const handleButtonDownloadClick = async () => {
    const anchor = anchorArchive.current!;
    const fileAssets = Object.fromEntries(assetList.map(({ alias, file }) => [alias, file]));
    const archive = await compress({ source: sourceRef.current, fileAssets });
    const objectUrl = URL.createObjectURL(archive);
    anchor.href = objectUrl;
    anchor.download = "download.zip";
    anchor.click();
    URL.revokeObjectURL(objectUrl);
  };

  const handleIFrameLoad = (ev: SyntheticEvent<HTMLIFrameElement, Event>) => {
    const frameWindow = ev.currentTarget.contentWindow!;
    frameWindow.addEventListener("error", (ev) =>
      setPreviewError("Error: " + (ev.error instanceof Error ? ev.error.message : String(ev.error))),
    );
    frameWindow.addEventListener("unhandledrejection", (ev) =>
      setPreviewError("Error: " + (ev.reason instanceof Error ? ev.reason.message : String(ev.reason))),
    );
  };

  return (
    <div className="w-full h-screen supports-[height:100dvh]:h-dvh flex flex-col bg-slate-100 text-slate-800">
      <header className="shrink-0 h-12 px-4 flex items-center gap-2 bg-slate-900 text-white shadow-md z-10">
        <div className="shrink-0 flex items-center gap-2">
          <img className="w-5 h-5" src="/icon.png" alt="icon" />
          <h1 className="text-sm font-semibold tracking-wide">MdStory</h1>
        </div>
        <div className="ml-auto min-w-0 overflow-x-auto overflow-y-hidden no-scrollbar">
          <div className="flex w-max items-center gap-1 whitespace-nowrap">
            <button
              className="btn-dark capitalize"
              type="button"
              title="Switch between split, source only and preview only"
              onClick={() => setViewMode(nextViewMode[viewMode])}
            >
              View: {viewMode}
            </button>
            <span className="w-px h-4 mx-1 bg-white/15"></span>
            <input ref={inputArchive} className="hidden" type="file" onChange={handleInputArchiveChange} />
            <button className="btn-dark" type="button" onClick={() => inputArchive.current!.click()}>
              Open Zip
            </button>
            <a ref={anchorArchive} className="hidden"></a>
            <button className="btn-dark" type="button" onClick={handleButtonDownloadClick}>
              Save Zip
            </button>
            <button
              className="btn-dark flex items-center gap-1"
              type="button"
              title="Quick reference"
              onClick={() => setHelpOpen(true)}
            >
              Help
            </button>
            <a className="btn-dark" target="_blank" href={import.meta.env.VITE_GITHUB}>
              GitHub
            </a>
          </div>
        </div>
      </header>

      <main className="grow flex flex-col md:flex-row overflow-hidden">
        {/* Panes stay mounted and are only hidden, so switching modes keeps the
            editor's scroll position and the built preview. */}
        <section
          className={
            (viewMode === "preview" ? "hidden" : "flex") +
            " flex-col min-h-0 " +
            (viewMode === "split"
              ? "md:w-1/2 h-1/2 md:h-auto border-b md:border-b-0 md:border-r border-slate-200"
              : "w-full h-full")
          }
        >
          <div className="shrink-0 px-3 h-9 flex items-center gap-2">
            <span className="shrink-0 text-xs font-medium text-slate-500 uppercase tracking-wider">Source</span>
            <div className="ml-auto min-w-0 overflow-x-auto overflow-y-hidden no-scrollbar">
              <div className="flex w-max items-center gap-1 whitespace-nowrap">
                <label className="btn-ghost relative flex items-center gap-1 overflow-hidden">
                  Tab: {tabSize}
                  <svg className="w-3 h-3" viewBox="0 0 12 12">
                    <path
                      d="M2,4 L6,8 L10,4"
                      stroke="currentColor"
                      strokeWidth={1.5}
                      strokeLinecap="round"
                      fill="none"
                    />
                  </svg>
                  <select
                    className="absolute inset-0 opacity-0 cursor-pointer"
                    value={tabSize}
                    onChange={(ev) => setTabSize(parseInt(ev.currentTarget.value))}
                  >
                    {tabSizeOptions.map((value, i) => (
                      <option className="text-center text-slate-800 visible" key={i} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="btn-ghost" type="button" onClick={() => setWrapText((value) => !value)}>
                  Wrap: {wrapText ? "On" : "Off"}
                </button>
                <button className="btn-ghost" type="button" onClick={() => setAssetsOpen((value) => !value)}>
                  Assets ({assetList.length}) {assetsOpen ? "▾" : "▸"}
                </button>
              </div>
            </div>
          </div>
          <div className="relative grow min-h-0 mx-3 mb-3 rounded-lg border border-slate-200 bg-white shadow-sm overflow-hidden text-sm">
            <CodeMirror
              className="w-full h-full"
              width="100%"
              height="100%"
              extensions={extensions}
              value={source}
              onCreateEditor={(view) => {
                viewRef.current = view;
              }}
              onChange={(value) => {
                sourceRef.current = value;
                setSource(value);
              }}
            />
          </div>
          {assetsOpen && (
            <div className="shrink-0 mx-3 mb-3 max-h-48 overflow-auto panel">
              <div className="flex items-center justify-between px-3 py-2 border-b border-slate-100">
                <span className="text-xs font-medium text-slate-500">Assets</span>
                <input className="hidden" ref={inputAssets} type="file" multiple onChange={handleInputAssetsChange} />
                <button className="btn-ghost" type="button" onClick={() => inputAssets.current!.click()}>
                  Upload
                </button>
              </div>
              {assetList.length === 0 ? (
                <p className="px-3 py-3 text-xs text-slate-400">No assets uploaded.</p>
              ) : (
                <ul className="p-2 space-y-1">
                  {assetList.map(({ alias, file }, i) => (
                    <li key={i} className="flex items-center gap-2 px-1 py-1 rounded-md hover:bg-slate-50">
                      <input
                        className={
                          "w-44 shrink-0 px-1.5 py-0.5 rounded border font-mono text-xs " +
                          (editingAlias === i ? "border-indigo-300 bg-white" : "border-transparent bg-transparent")
                        }
                        type="text"
                        value={alias}
                        readOnly={editingAlias !== i}
                        title="Double-click to rename"
                        onDoubleClick={() => handleInputAliasDoubleClick(i)}
                        onKeyDown={(ev) => handleInputAliasKeyDown(i, ev)}
                        onBlur={() => handleInputAliasBlur(i)}
                        onChange={(ev) => handleInputAliasChange(i, ev)}
                      />
                      <span className="grow min-w-0 truncate text-xs text-slate-400">{file.name}</span>
                      <button
                        className="shrink-0 w-6 h-6 rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 cursor-pointer transition-colors"
                        type="button"
                        title="Delete"
                        onClick={() => handleButtonDeleteClick(i)}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <section
          className={
            (viewMode === "source" ? "hidden" : "flex") +
            " flex-col min-h-0 " +
            (viewMode === "split" ? "md:w-1/2 h-1/2 md:h-auto" : "w-full h-full")
          }
        >
          <div className="shrink-0 px-3 h-9 flex items-center justify-between">
            <span className="flex items-center gap-2 text-xs font-medium text-slate-500 uppercase tracking-wider">
              Preview
              {previewStale && <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span>}
            </span>
            <div className="flex items-center gap-1">
              <label
                className="btn-ghost relative flex items-center gap-1 overflow-hidden"
                title="Template used to render the story"
              >
                {templates.find(({ name }) => name === templateName)?.label ?? templateName}
                <svg className="w-3 h-3" viewBox="0 0 12 12">
                  <path
                    d="M2,4 L6,8 L10,4"
                    stroke="currentColor"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    fill="none"
                  />
                </svg>
                <select
                  className="absolute inset-0 opacity-0 cursor-pointer"
                  value={templateName}
                  onChange={handleSelectTemplateChange}
                >
                  {templates.map(({ name, label }) => (
                    <option className="text-center text-slate-800 visible" key={name} value={name}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn-ghost" type="button" onClick={() => void refreshPreview()}>
                Refresh
              </button>
              {preview && (
                <a className="btn-ghost" href={preview.downloadUrl} download={preview.downloadName}>
                  Export HTML
                </a>
              )}
            </div>
          </div>
          <div className="relative grow min-h-0 mx-3 mb-3 rounded-lg border border-slate-200 bg-white shadow-sm overflow-hidden">
            {preview ? (
              <iframe className="w-full h-full" src={preview.previewUrl} onLoad={handleIFrameLoad} />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-sm text-slate-400">
                {previewStale ? "Building preview…" : "Start writing to see the preview."}
              </div>
            )}
            {previewError && (
              <div className="absolute inset-x-3 bottom-3 px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-red-600 text-xs shadow-sm wrap-break-word">
                {previewError}
              </div>
            )}
          </div>
        </section>
      </main>

      {helpOpen && <HelpDialog onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
