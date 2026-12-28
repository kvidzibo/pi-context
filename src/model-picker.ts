import { keyHint, ModelSelectorComponent, type ExtensionAPI, type ExtensionCommandContext, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { modelKey } from "./projection.ts";

export function chooseModel(pi: ExtensionAPI, ctx: ExtensionCommandContext, title: string, action: string, message: string) {
  // Pi exposes the session registry to extensions, not the ModelRuntime used by /model.
  const registry = ctx.modelRegistry;
  const catalog: Pick<ModelRuntime, "getAvailableSnapshot" | "getModel" | "getError" | "refresh"> = {
    getAvailableSnapshot: () => registry.getAvailable(),
    getModel: (provider, id) => registry.find(provider, id),
    getError: () => registry.getError(),
    refresh: options => registry.refresh(options),
  };
  const { defaultProvider, defaultModel } = pi.getSettings();
  const preferred = defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined;
  return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
    const selector = new ModelSelectorComponent(tui, ctx.model, catalog as ModelRuntime, ctx.scopedModels,
      model => done(modelKey(model)), () => done(undefined), undefined, undefined, preferred);
    // Put the assignment hint before the bottom border, in place of /model’s save-default hint.
    selector.children.splice(-1, 0, new Text(theme.fg("dim", "  " + title + "  ·  ") + keyHint("tui.select.confirm", action)
      + theme.fg("dim", "  ·  ") + keyHint("tui.select.cancel", "cancel"), 0, 0));
    return selector;
  }, { blocked: { kind: "question", message } });
}
