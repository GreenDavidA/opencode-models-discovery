// Models Discovery Desktop Console (GUI half).
// Talks to the server plugin RPC "opencode.models-discovery" (opencode-models-discovery).
// Deployed as a GUI-only plugin folder (plugin.toml + init.ts, no package.json).

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC_ID = "opencode.models-discovery"

// User-facing copy lives in locales/en.json (dotted keys, {{placeholder}}
// args, read via I18n.T — the Desktop plugin convention; English only so
// far). Dates and relative times go through I18n.Date/I18n.RelativeTime.

// Desktop dialog drawing standards: spacing is pt values on layout props
// (pad/px/py/…, gap — there is no CSS-variable layer), and the official
// plugins mirror the app's own dialog CSS (see packages/desktop/plugins/
// usage/view.js in the opencode repo): 13 pt body with lineHeight 16/20 and
// tracking -0.04, 15 pt dialog title, 16 pt content insets and section gaps,
// 12 pt card insets, 8 pt corner radii, 0.5 pt border-base edges. Style
// objects shared by many nodes are frozen (plugin-api.md frozen-props note).
const TITLE = Object.freeze({ size: 15, weight: "medium", lineHeight: 20, tracking: -0.13, color: "text-chrome" })
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, tracking: -0.04 })
const BODY_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 })
const HINT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.04 })
const MONO = Object.freeze({ size: 12, mono: true, lineHeight: 16 })
const CARD = Object.freeze({ fill: "bg-weak", border: "border-weak", radius: 8, pad: 16, gap: 12 })

export default plugin.defineWindow((ctx) => {
  const { Server, Dialog, Toast, I18n } = ctx.services

  // ---- state -------------------------------------------------------------

  const state = {
    phase: "idle" as "idle" | "loading" | "ready" | "error",
    error: "",
    report: "",
    providers: [] as any[],
    cache: [] as any[],
    overrides: [] as any[],
    busy: false,
    saving: false,
    refreshMode: "cached" as "cached" | "force",
    tab: "providers" as "providers" | "caches" | "overrides",
    selectedProvider: "" as string,
    selectedModel: "" as string,
    expanded: null as string[] | null,
    selectedCache: "" as string,
    selectedOverride: "" as string,
    showDetails: false,
    draft: null as any,
  }

  let attempt = 0

  const changed = ctx.CreateSignal()

  function ver(): string {
    return [
      attempt,
      state.busy,
      state.saving,
      state.refreshMode,
      state.tab,
      state.selectedProvider,
      state.selectedModel,
      state.selectedCache,
      state.selectedOverride,
      state.showDetails,
      changed.Version(),
    ].join(":")
  }

  function errText(err: any): string {
    if (err && typeof err.message === "string" && err.message) return err.message
    if (err && typeof err === "string") return err
    return String(err)
  }

  // ---- RPC ---------------------------------------------------------------

  async function rpc(method: string, input?: any): Promise<any> {
    const res = await Server.RpcAsync(RPC_ID, method, input)
    if (!res.ok) {
      const why = res.error || res.text || `HTTP ${res.status}`
      throw new Error(`${method} failed: ${why}`)
    }
    let out = res.json
    if (out === undefined && res.text) {
      try { out = JSON.parse(res.text) } catch { /* leave undefined */ }
    }
    // The server's HTTP API wraps RPC results: request body {input}, 200 body
    // {output}. Unwrap the envelope when the host hands the raw body through.
    if (out && typeof out === "object" && !Array.isArray(out) && out.output !== undefined) {
      out = out.output
    }
    return out
  }

  // ---- actions -----------------------------------------------------------

  // Last scope passed to load(); silent revalidations (tab switches) reuse it
  // so a --provider-scoped console stays scoped.
  let loadScope: string | undefined

  async function load(providerID?: string, silent = false): Promise<void> {
    const my = ++attempt
    loadScope = providerID
    // A silent revalidation over ready data keeps the current view on screen
    // (no loading flicker) and keeps the previous data if the read fails.
    if (!silent || state.phase !== "ready") state.phase = "loading"
    state.error = ""
    changed.Fire()
    try {
      const [statusOut, cacheOut, overrideOut] = await Promise.all([
        rpc("status", providerID ? { details: true, providerID } : { details: true }),
        rpc("cacheInspect", {}),
        rpc("overrideList", {}),
      ])
      if (my !== attempt) return // a newer load superseded this one
      state.report = statusOut.report || ""
      state.providers = statusOut.providers || []
      state.cache = cacheOut.entries || []
      state.overrides = overrideOut.overrides || []
      if (state.expanded === null) {
        // Tree node ids carry the "p:" prefix; expandedIds must match those.
        state.expanded = state.providers.map((p: any) => `p:${p.id}`)
      }
      if (state.draft) {
        // Re-sync the open override editor with freshly loaded model data.
        const p = state.providers.find((x: any) => x.id === state.draft.providerID)
        const m = p ? (p.models || []).find((x: any) => x.id === state.draft.modelID) : null
        if (m) initOverrideDraft(p.id, m)
        else state.draft = null
      }
      state.phase = "ready"
    } catch (err) {
      if (my !== attempt) return
      if (silent && state.phase === "ready") return // keep showing the previous data
      state.error = errText(err)
      state.phase = "error"
    }
    changed.Fire()
  }

  async function refresh(force: boolean): Promise<void> {
    state.busy = true
    changed.Fire()
    try {
      // Toast wording mirrors the TUI refresh command.
      const out = await rpc("refresh", { force })
      const models = out.models || 0
      const providers = out.providers || 0
      const failures = out.failures || []
      if (failures.length === 0) {
        Toast.Success(
          I18n.T("app.name"),
          force
            ? I18n.T("refresh.discoveredForced", { models: String(models), providers: String(providers) })
            : I18n.T("refresh.discovered", { models: String(models), providers: String(providers) }),
        )
      } else {
        const authFailures = failures.filter(
          (f: any) => f.isAuthError || f.status === 401 || f.status === 403,
        )
        if (models === 0) {
          Toast.Error(
            I18n.T("app.name"),
            authFailures.length > 0
              ? I18n.T("refresh.authFailed", { providers: authFailures.map((f: any) => f.providerID).join(", ") })
              : I18n.T("refresh.failed", { failures: failures.map((f: any) => `${f.providerID} (${f.message})`).join(", ") }),
          )
        } else if (authFailures.length > 0) {
          // The GUI toast set has no "warning" variant (TUI uses one); Info is the closest tone.
          Toast.Info(
            I18n.T("app.name"),
            I18n.T("refresh.partialAuth", { models: String(models), providers: authFailures.map((f: any) => f.providerID).join(", ") }),
          )
        } else {
          Toast.Info(
            I18n.T("app.name"),
            I18n.T("refresh.partialErrors", { models: String(models), providers: failures.map((f: any) => f.providerID).join(", ") }),
          )
        }
      }
      await load()
    } catch (err) {
      Toast.Error(I18n.T("app.name"), I18n.T("refresh.failedOp", { error: errText(err) }))
    } finally {
      state.busy = false
      changed.Fire()
    }
  }

  async function clearCache(providerID?: string): Promise<void> {
    const ok = await Dialog.ConfirmAsync({
      title: I18n.T("cache.clearTitle"),
      body: providerID
        ? I18n.T("cache.clearBodyProvider", { provider: providerID })
        : I18n.T("cache.clearBodyAll"),
      confirmLabel: I18n.T("cache.clearConfirm"),
      cancelLabel: I18n.T("common.cancel"),
      destructive: true,
    })
    if (!ok) return
    state.busy = true
    changed.Fire()
    try {
      // Toast wording mirrors the TUI cache operations.
      const out = await rpc("cacheClear", providerID ? { providerID } : {})
      Toast.Success(
        I18n.T("app.name"),
        providerID
          ? I18n.T("cache.clearedProvider", { provider: providerID })
          : I18n.T("cache.clearedAll", { count: String(out.cleared) }),
      )
      await load()
    } catch (err) {
      Toast.Error(I18n.T("app.name"), I18n.T("cache.operationFailed", { error: errText(err) }))
    } finally {
      state.busy = false
      changed.Fire()
    }
  }

  function selectedOverrideRecord(): any | null {
    if (!state.selectedOverride) return null
    return state.overrides.find((o: any) => overrideKey(o) === state.selectedOverride) || null
  }

  function overrideKey(o: any): string {
    return `${o.providerID}/${o.modelID}`
  }

  async function toggleOverride(): Promise<void> {
    const o = selectedOverrideRecord()
    if (!o) return
    state.busy = true
    changed.Fire()
    try {
      await rpc("overrideSet", {
        providerID: o.providerID,
        modelID: o.modelID,
        patch: o.patch,
        enabled: !o.enabled,
      })
      Toast.Success(
        I18n.T("app.name"),
        o.enabled
          ? I18n.T("override.disabledMsg", { key: overrideKey(o) })
          : I18n.T("override.enabledMsg", { key: overrideKey(o) }),
      )
      await load()
    } catch (err) {
      Toast.Error(I18n.T("override.toggleFailed"), errText(err))
    } finally {
      state.busy = false
      changed.Fire()
    }
  }

  async function deleteOverrideRecord(o: any): Promise<void> {
    const ok = await Dialog.ConfirmAsync({
      title: I18n.T("override.delete"),
      body: I18n.T("override.deleteConfirm", { key: overrideKey(o) }),
      confirmLabel: I18n.T("override.deleteButton"),
      cancelLabel: I18n.T("common.cancel"),
      destructive: true,
    })
    if (!ok) return
    state.busy = true
    changed.Fire()
    try {
      await rpc("overrideDelete", { providerID: o.providerID, modelID: o.modelID })
      Toast.Success(I18n.T("app.name"), I18n.T("override.deleted"))
      if (state.selectedOverride === overrideKey(o)) state.selectedOverride = ""
      await load()
    } catch (err) {
      Toast.Error(I18n.T("app.name"), I18n.T("override.deleteFailed", { error: errText(err) }))
    } finally {
      state.busy = false
      changed.Fire()
    }
  }

  async function deleteOverride(): Promise<void> {
    const o = selectedOverrideRecord()
    if (!o) return
    await deleteOverrideRecord(o)
  }

  // Add-override form editors (host-owned; survive re-renders).
  const addProviderEd = ctx.CreateEditor("")
  const addModelEd = ctx.CreateEditor("")
  const addPatchEd = ctx.CreateEditor("")

  // Guided override-editor fields (model detail pane), mirroring the TUI's
  // per-field override editing without nested dialogs.
  const draftNameEd = ctx.CreateEditor("")
  const draftContextEd = ctx.CreateEditor("")
  const draftOutputEd = ctx.CreateEditor("")
  const draftInputEd = ctx.CreateEditor("")

  function fmtLimit(v: number | undefined): string {
    return v != null ? String(v) : ""
  }

  function initOverrideDraft(providerID: string, model: any): void {
    const ov = model.override && typeof model.override === "object" ? model.override : null
    const dv = model.defaultValues && typeof model.defaultValues === "object" ? model.defaultValues : null
    if (!dv && !ov) {
      draftNameEd.SetText("")
      draftContextEd.SetText("")
      draftOutputEd.SetText("")
      draftInputEd.SetText("")
      state.draft = null
      return
    }
    // Per field, a "Default" checkbox: checked when the patch carries no value
    // for it (control disabled, showing the default). Unchecked → the control
    // is enabled with the saved override, or the default when none was saved.
    const ovName = typeof ov?.name === "string" ? ov.name : undefined
    const defName = typeof dv?.name === "string" ? dv.name : undefined
    const ovLimits: Record<string, number | undefined> = {
      context: ov?.limit?.context != null ? Number(ov.limit.context) : undefined,
      output: ov?.limit?.output != null ? Number(ov.limit.output) : undefined,
      input: ov?.limit?.input != null ? Number(ov.limit.input) : undefined,
    }
    const defLimits: Record<string, number | undefined> = {
      context: dv?.limit?.context != null ? Number(dv.limit.context) : undefined,
      output: dv?.limit?.output != null ? Number(dv.limit.output) : undefined,
      input: dv?.limit?.input != null ? Number(dv.limit.input) : undefined,
    }
    const ovToggles: Record<string, boolean | undefined> = {
      reasoning: typeof ov?.reasoning === "boolean" ? Boolean(ov.reasoning) : undefined,
      tools: typeof ov?.capabilities?.tools === "boolean" ? Boolean(ov.capabilities.tools) : undefined,
      attachment: typeof ov?.attachment === "boolean" ? Boolean(ov.attachment) : undefined,
    }
    const defToggles: Record<string, boolean> = {
      reasoning: Boolean(dv?.reasoning ?? false),
      tools: Boolean(dv?.capabilities?.tools ?? false),
      attachment: Boolean(dv?.attachment ?? false),
    }
    state.draft = {
      providerID,
      modelID: model.id,
      useDefault: {
        name: ovName === undefined,
        context: ovLimits.context === undefined,
        output: ovLimits.output === undefined,
        input: ovLimits.input === undefined,
        reasoning: ovToggles.reasoning === undefined,
        tools: ovToggles.tools === undefined,
        attachment: ovToggles.attachment === undefined,
      },
      saved: {
        name: ovName,
        context: ovLimits.context,
        output: ovLimits.output,
        input: ovLimits.input,
        reasoning: ovToggles.reasoning,
        tools: ovToggles.tools,
        attachment: ovToggles.attachment,
      },
      toggles: {
        reasoning: ovToggles.reasoning ?? defToggles.reasoning,
        tools: ovToggles.tools ?? defToggles.tools,
        attachment: ovToggles.attachment ?? defToggles.attachment,
      },
    }
    draftNameEd.SetText(ovName ?? defName ?? "")
    draftContextEd.SetText(fmtLimit(ovLimits.context ?? defLimits.context))
    draftOutputEd.SetText(fmtLimit(ovLimits.output ?? defLimits.output))
    draftInputEd.SetText(fmtLimit(ovLimits.input ?? defLimits.input))
  }

  // Toggling a field's Default checkbox rewrites its control: checked → the
  // default value (control disabled); unchecked → the saved override, or the
  // default when nothing was saved.
  function setUseDefault(field: string, on: boolean): void {
    const d = state.draft
    if (!d) return
    d.useDefault[field] = on
    const provider = state.providers.find((p: any) => p.id === d.providerID)
    const model = provider ? (provider.models || []).find((m: any) => m.id === d.modelID) : null
    const dv = model && model.defaultValues && typeof model.defaultValues === "object" ? model.defaultValues : {}
    if (field === "name") {
      const def = typeof dv.name === "string" ? dv.name : ""
      draftNameEd.SetText(on ? def : (d.saved.name ?? def))
    } else if (field === "context" || field === "output" || field === "input") {
      const def = dv.limit ? dv.limit[field] : undefined
      const val = on ? def : (d.saved[field] ?? def)
      const ed = field === "context" ? draftContextEd : field === "output" ? draftOutputEd : draftInputEd
      ed.SetText(fmtLimit(val))
    } else {
      const def =
        field === "reasoning"
          ? Boolean(dv.reasoning ?? false)
          : field === "tools"
            ? Boolean(dv.capabilities?.tools ?? false)
            : Boolean(dv.attachment ?? false)
      d.toggles[field] = on ? def : (d.saved[field] ?? def)
    }
    changed.Fire()
  }

  // The right-aligned "Default" checkbox at the end of a field row.
  function defaultCheck(field: string): any {
    const d = state.draft
    return ui.checkbox({
      text: I18n.T("field.default"),
      checked: d ? Boolean(d.useDefault[field]) : true,
      disabled: !d || state.saving,
      onChange: (ev: any) => { setUseDefault(field, Boolean(ev.checked)) },
    })
  }

  // One structured field row: fixed-width label beside its control, so every
  // row's control column lines up; `field` adds the trailing Default checkbox.
  function fieldRow(label: string, control: any, field?: string): any {
    const children: any[] = [
      ui.text(label, { ...BODY, color: "text-weak", w: 76, shrink: true }),
      control,
    ]
    if (field) children.push(defaultCheck(field))
    return ui.row({ key: `field-${label}`, gap: 8, align: "center", w: "full" }, children)
  }

  function switchRow(label: string, checked: boolean, key: "reasoning" | "tools" | "attachment"): any {
    const d = state.draft
    const usingDefault = d ? Boolean(d.useDefault[key]) : true
    return fieldRow(
      label,
      ui.row({ gap: 8, align: "center", grow: 1 }, [
        ui.switch({
          checked,
          disabled: state.saving || !d || usingDefault,
          onChange: (ev: any) => {
            if (!state.draft) return
            state.draft.toggles[key] = Boolean(ev.checked)
            changed.Fire()
          },
        }),
      ]),
      key,
    )
  }

  async function saveOverrideDraft(): Promise<void> {
    const d = state.draft
    if (!d) return
    const provider = state.providers.find((p: any) => p.id === d.providerID)
    const model = provider ? (provider.models || []).find((m: any) => m.id === d.modelID) : null
    if (!model) return
    const dv = model.defaultValues && typeof model.defaultValues === "object" ? model.defaultValues : {}
    // Merge onto the existing patch (TUI clones it too), then write each
    // guided field: differing from its default → set; at its default → clear.
    const patch: Record<string, any> =
      model.override && model.override.patch && typeof model.override.patch === "object"
        ? JSON.parse(JSON.stringify(model.override.patch))
        : {}

    // Default-checked fields always leave the patch (rewritten/blanked on save).
    if (d.useDefault.name) {
      delete patch.name
    } else {
      const name = draftNameEd.Text().trim()
      const baseName = typeof dv.name === "string" ? dv.name : undefined
      if (name && name !== baseName) patch.name = name
      else delete patch.name
    }

    const limit: Record<string, any> = {
      ...(patch.limit && typeof patch.limit === "object" ? patch.limit : {}),
    }
    const limitFields: [string, any][] = [
      ["context", draftContextEd],
      ["output", draftOutputEd],
      ["input", draftInputEd],
    ]
    for (const [key, ed] of limitFields) {
      if (d.useDefault[key]) {
        delete limit[key]
        continue
      }
      const raw = ed.Text().trim()
      const base = dv.limit ? dv.limit[key] : undefined
      if (!raw) {
        delete limit[key]
        continue
      }
      const num = Number(raw)
      if (!Number.isFinite(num) || num <= 0) {
        Toast.Error(I18n.T("app.name"), I18n.T("field.limitInvalid"))
        return
      }
      if (base != null && num === base) delete limit[key]
      else limit[key] = num
    }
    if (Object.keys(limit).length > 0) patch.limit = limit
    else delete patch.limit

    const caps: Record<string, any> = {
      ...(patch.capabilities && typeof patch.capabilities === "object" ? patch.capabilities : {}),
    }
    const toggleFields: [string, boolean, any][] = [
      ["reasoning", d.toggles.reasoning, dv.reasoning],
      ["attachment", d.toggles.attachment, dv.attachment],
    ]
    for (const [key, on, base] of toggleFields) {
      if (d.useDefault[key]) delete patch[key]
      else if (on !== Boolean(base ?? false)) patch[key] = on
      else delete patch[key]
    }
    if (d.useDefault.tools) delete caps.tools
    else if (d.toggles.tools !== Boolean(dv.capabilities?.tools ?? false)) caps.tools = d.toggles.tools
    else delete caps.tools
    if (Object.keys(caps).length > 0) patch.capabilities = caps
    else delete patch.capabilities

    if (Object.keys(patch).length === 0) {
      Toast.Info(
        I18n.T("app.name"),
        model.override ? I18n.T("save.noChangesDefault") : I18n.T("save.noChanges"),
      )
      return
    }

    state.saving = true
    changed.Fire()
    try {
      const enabled = model.override ? model.override.enabled !== false : true
      await rpc("overrideSet", { providerID: d.providerID, modelID: d.modelID, patch, enabled })
      Toast.Success(I18n.T("app.name"), I18n.T("override.saved"))
      await load()
    } catch (err) {
      // Server-side patch validation errors arrive as RPC failure text.
      Toast.Error(I18n.T("app.name"), I18n.T("override.rejected", { error: errText(err) }))
    } finally {
      state.saving = false
      changed.Fire()
    }
  }

  async function saveOverride(): Promise<void> {
    const providerID = addProviderEd.Text().trim()
    const modelID = addModelEd.Text().trim()
    const patchText = addPatchEd.Text().trim()
    if (!providerID || !modelID || !patchText) {
      Toast.Error(I18n.T("override.missingTitle"), I18n.T("override.missing"))
      return
    }
    let patch: any
    try {
      patch = JSON.parse(patchText)
    } catch (err) {
      Toast.Error(I18n.T("override.invalidPatchTitle"), errText(err))
      return
    }
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      Toast.Error(I18n.T("override.invalidPatchTitle"), I18n.T("override.invalidPatch"))
      return
    }
    state.saving = true
    changed.Fire()
    try {
      // Preserve the enabled flag when replacing an existing override.
      const existing = state.overrides.find(
        (o: any) => o.providerID === providerID && o.modelID === modelID,
      )
      await rpc(
        "overrideSet",
        existing
          ? { providerID, modelID, patch, enabled: existing.enabled }
          : { providerID, modelID, patch },
      )
      Toast.Success(I18n.T("app.name"), I18n.T("override.saved"))
      addProviderEd.SetText("")
      addModelEd.SetText("")
      addPatchEd.SetText("")
      await load()
    } catch (err) {
      // Server-side patch validation errors arrive as RPC failure text.
      Toast.Error(I18n.T("app.name"), I18n.T("override.rejected", { error: errText(err) }))
    } finally {
      state.saving = false
      changed.Fire()
    }
  }

  // ---- commands ----------------------------------------------------------

  ctx.AddCommand({
    id: "console",
    title: I18n.T("command.console.title"),
    description: I18n.T("command.console.description"),
    group: I18n.T("command.category"),
    slash: { name: "models-discovery-console", arguments: true },
    run: (input?: string) => {
      // TUI parity: --provider <id> (or provider: <id>) scopes the view to one provider.
      const raw = typeof input === "string" ? input.trim() : ""
      const providerMatch = raw.match(/(?:^|\s)(?:--provider(?:-id)?|provider(?:-id)?)(?:=|\s+)([^\s]+)/i)
      const providerID = providerMatch?.[1]
      if (providerID) {
        state.selectedProvider = providerID
        state.selectedModel = ""
        state.expanded = [`p:${providerID}`]
      }
      void load(providerID)
      Dialog.Open("console")
    },
  })

  ctx.AddCommand({
    id: "refresh",
    title: I18n.T("command.refresh.title"),
    description: I18n.T("command.refresh.description"),
    group: I18n.T("command.category"),
    slash: { name: "models-discovery-refresh", arguments: true },
    run: async (input?: string) => {
      // TUI parity: case-insensitive substring, so "force", "--force" and
      // phrases like "force refresh" all trigger a forced refresh.
      const force = (input || "").toLowerCase().includes("force")
      await refresh(force)
    },
  })

  ctx.AddCommand({
    id: "status",
    title: I18n.T("command.status.title"),
    description: I18n.T("command.status.description"),
    group: I18n.T("command.category"),
    slash: { name: "models-discovery-status", arguments: true },
    run: async (input?: string) => {
      try {
        // Arguments mirror the server tool's status input and the TUI console's
        // --provider flag; "details" adds the per-model limit/capability lines.
        const raw = typeof input === "string" ? input.trim() : ""
        const providerMatch = raw.match(/(?:^|\s)(?:--provider(?:-id)?|provider(?:-id)?)(?:=|\s+)([^\s]+)/i)
        const providerID = providerMatch?.[1]
        const details = /(?:^|\s)--?details(?:\s|$)/i.test(raw)
        const out = await rpc("status", {
          ...(providerID ? { providerID } : {}),
          ...(details ? { details: true } : {}),
        })
        const report = out && typeof out.report === "string" ? out.report : ""
        await Dialog.AlertAsync({
          title: I18n.T("status.title"),
          body: report || I18n.T("status.emptyReport"),
        })
      } catch (err) {
        Toast.Error(I18n.T("status.failed"), errText(err))
      }
    },
  })

  // ---- dialog ------------------------------------------------------------

  ctx.AddDialog({
    id: "console",
    title: I18n.T("app.name"),
    size: "large",
    render: (view) =>
      view.Memo("console", ver(), () => buildConsole(view)),
  })

  // ---- view builders (synchronous) ---------------------------------------

  function buildConsole(view: any): any {
    // The memo key must cover EVERY piece of state the factory's closure
    // captures (or bakes into node props): the header holds the Refresh
    // button's disabled/loading and the segmented control's value, so all
    // three belong in the key — a missing one silently reuses the cached
    // node and clicks appear to do nothing.
    const header = view.Memo("header", `${state.busy}:${state.phase}:${state.refreshMode}`, () =>
      ui.row(
        { key: "console-header", gap: 8, align: "center", w: "full" },
        [
          ui.text(I18n.T("app.name"), TITLE),
          ui.button({
            text: I18n.T("header.refresh"),
            size: "small",
            disabled: state.busy,
            loading: state.busy,
            help: I18n.T("header.refresh.help"),
            onPress: () => { void refresh(state.refreshMode === "force") },
          }),
          // One action, two cache modes (the TUI's force switch), so the
          // mode reads as part of Refresh instead of a meaning-less button.
          ui.segmented({
            key: "refresh-mode",
            value: state.refreshMode,
            showLabels: true,
            items: [
              { id: "cached", label: I18n.T("header.mode.cached") },
              { id: "force", label: I18n.T("header.mode.force") },
            ],
            onChange: (ev: any) => {
              if (state.busy) return
              state.refreshMode = ev.value === "force" ? "force" : "cached"
              changed.Fire()
            },
          }),
          ui.spacer({ grow: 1 }),
          // Standard dialog close (dialogHeader's button / pairing's custom
          // header): a 20x20 dialog-close icon button; Esc closes too.
          ui.box(
            {
              key: "console-close",
              role: "button",
              label: I18n.T("header.close"),
              w: 20,
              h: 20,
              mt: -2,
              mr: -2,
              radius: 4,
              center: true,
              hover: "surface-hover",
              onPress: () => { Dialog.Close() },
            },
            // NOTE: the dev branch pairs this with ui.icon("dialog-close"),
            // but that name only exists in newer builds; this app's
            // BuiltinIconName has "close"/"close-small". Unknown names pass
            // typecheck yet fall back to the default (folder) glyph.
            [ui.icon("close", { size: 16, color: "icon-weak" })],
          ),
        ],
      ),
    )

    const tabs = ui.tabs({
      key: "console-tabs",
      items: [
        { id: "providers", label: I18n.T("tab.providers") },
        { id: "caches", label: I18n.T("tab.caches"), badge: state.cache.length ? String(state.cache.length) : undefined },
        { id: "overrides", label: I18n.T("tab.overrides"), badge: state.overrides.length ? String(state.overrides.length) : undefined },
      ],
      value: state.tab,
      variant: "underline",
      size: "small",
      onChange: (ev: any) => {
        state.tab = ev.value
        changed.Fire()
        // Silent revalidation: picks up changes made outside this dialog
        // (TUI commands, config reloads) without a loading flicker.
        if (state.phase === "ready") void load(loadScope, true)
      },
    })

    let body: any
    if (state.phase === "error") {
      body = ui.col(
        { gap: 12, w: "full", grow: 1 },
        [
          ui.text(state.error, { ...BODY, color: "status-danger", wrap: true, selectable: true }),
          ui.button({
            text: I18n.T("common.retry"),
            size: "small",
            onPress: () => { void load() },
          }),
        ],
      )
    } else if (state.tab === "providers") {
      body = buildProviders()
    } else if (state.tab === "caches") {
      body = buildCaches()
    } else {
      body = buildOverrides()
    }

    // Stable keys let the host diff in place across tab switches instead of
    // re-placing unkeyed subtrees (the official plugins key every durable
    // structural node — see browser/panel.js, usage/view.js).
    return ui.col(
      { key: "console-root", gap: 16, pad: 16, w: "full", h: "full" },
      [
        header,
        tabs,
        ui.col({ key: "console-body", w: "full", grow: 1, minH: 0, gap: 8 }, [
          freshnessLine(),
          body,
        ].filter(Boolean)),
      ],
    )
  }

  function buildProviders(): any {
    if (state.phase === "idle" || state.phase === "loading") {
      return ui.col({ w: "full", grow: 1, align: "center", justify: "center" }, [
        ui.text(state.phase === "loading" ? I18n.T("state.loadingDiscovery") : I18n.T("state.empty"), {
          color: "text-weaker",
        }),
      ])
    }

    // status {details:true} also embeds the full model list in the report,
    // which duplicates the tree below; show only its summary line here.
    const reportSummary = state.report.split("\n")[0]
    const reportLine = reportSummary
      ? ui.text(reportSummary, { ...HINT, color: "text-weaker", wrap: true })
      : null

    const treeItems = state.providers.map((p: any) => ({
      id: `p:${p.id}`,
      label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
      detail: p.error ? p.error.message : undefined,
      badge: p.error
        ? (p.error.isAuthError ? I18n.T("badge.authError") : I18n.T("badge.error"))
        : String(p.modelCount ?? (p.models ? p.models.length : 0)),
      expandable: true,
      children: (p.models || []).map((m: any) => ({
        id: `m:${p.id}::${m.id}`,
        label: m.name || m.id,
        // TUI parity: overridden models are marked ("* = overridden" there).
        // The multi-line model.detail stays out of tree rows; the detail pane shows it.
        badge: m.override ? I18n.T("badge.overridden") : undefined,
      })),
    }))

    const tree = ui.tree({
      key: "providers-tree",
      items: treeItems,
      selectedId:
        state.selectedModel && state.selectedProvider
          ? `m:${state.selectedProvider}::${state.selectedModel}`
          : state.selectedProvider
            ? `p:${state.selectedProvider}`
            : undefined,
      expandedIds: state.expanded || [],
      onSelect: (ev: any) => {
        const id: string = ev.id
        if (id.startsWith("p:")) {
          state.selectedProvider = id.slice(2)
          state.selectedModel = ""
          state.draft = null
          state.showDetails = false
        } else if (id.startsWith("m:")) {
          const rest = id.slice(2)
          const idx = rest.indexOf("::")
          state.selectedProvider = rest.slice(0, idx)
          state.selectedModel = rest.slice(idx + 2)
          state.showDetails = false
          const p = state.providers.find((x: any) => x.id === state.selectedProvider)
          const m = p ? (p.models || []).find((x: any) => x.id === state.selectedModel) : null
          if (m) initOverrideDraft(state.selectedProvider, m)
        }
        changed.Fire()
      },
      onToggle: (ev: any) => {
        const list = state.expanded ? state.expanded.slice() : []
        const idx = list.indexOf(ev.id)
        if (ev.expanded && idx === -1) list.push(ev.id)
        if (!ev.expanded && idx !== -1) list.splice(idx, 1)
        state.expanded = list
        changed.Fire()
      },
    })

    const detail = buildProviderDetail()

    return ui.col(
      { gap: 12, w: "full", grow: 1 },
      [
        reportLine,
        ui.row(
          { gap: 12, w: "full", grow: 1 },
          [
            ui.col({ grow: 1, minW: 240, h: "full" }, [tree]),
            ui.frame(
              { key: "provider-detail", ...CARD, grow: 1, minW: 220, h: "full", scrollY: true },
              detail,
            ),
          ],
        ),
      ].filter(Boolean),
    )
  }

  function buildProviderDetail(): any[] {
    const provider = state.providers.find((p: any) => p.id === state.selectedProvider)
    if (!provider) {
      return [
        ui.text(I18n.T("detail.selectProviderOrModel"), {
          ...HINT,
          color: "text-weaker",
          wrap: true,
        }),
      ]
    }
    if (provider.error) {
      return [
        ui.text(I18n.T("detail.errorTitle", { name: provider.name || provider.id }), { ...BODY_MED }),
        ui.text(provider.error.message, {
          ...BODY,
          color: "status-danger",
          wrap: true,
          selectable: true,
        }),
        provider.error.statusText
          ? ui.text(`HTTP ${provider.error.status || ""} ${provider.error.statusText}`.trim(), {
              ...BODY,
              color: "text-weak",
            })
          : null,
        provider.error.isAuthError
          ? ui.text(I18n.T("detail.authError"), {
              ...BODY,
              color: "status-warning",
              wrap: true,
            })
          : null,
      ].filter(Boolean)
    }
    const model = state.selectedModel
      ? (provider.models || []).find((m: any) => m.id === state.selectedModel)
      : null
    if (!model) {
      return [
        ui.text(provider.name || provider.id, { ...BODY_MED }),
        ui.text(I18n.T("detail.modelCount", { count: String(provider.modelCount ?? (provider.models || []).length) }), {
          ...BODY,
          color: "text-weak",
        }),
        ui.text(I18n.T("detail.selectModel"), {
          ...HINT,
          color: "text-weaker",
          wrap: true,
        }),
      ]
    }
    const dv = model.defaultValues && typeof model.defaultValues === "object" ? model.defaultValues : {}
    const ov = model.override && typeof model.override === "object" ? model.override : null
    const draft =
      state.draft && state.draft.providerID === provider.id && state.draft.modelID === model.id
        ? state.draft
        : null

    const parts: any[] = [
      ui.text(model.name || model.id, { ...BODY_MED, wrap: true }),
      ui.text(model.id, { ...MONO, color: "text-weak", wrap: true, selectable: true }),
    ]

    // Structured fields, one row per overridable field (the server patch
    // schema allows: name, limit.{context,output,input}, reasoning,
    // attachment, capabilities.tools, plus cost/compatibility/variants and
    // capabilities.input/output which stay in the Overrides tab's raw form).
    // Each row ends with a right-aligned Default checkbox: checked → the
    // control is disabled and shows the default; unchecked → enabled with the
    // saved override, or the default when none was saved.
    const ud = (f: string): boolean => (draft ? Boolean(draft.useDefault[f]) : true)
    const defName = typeof dv.name === "string" ? dv.name : ""
    parts.push(
      fieldRow(
        I18n.T("field.name"),
        ui.field({
          editor: draftNameEd,
          placeholder: defName || I18n.T("field.namePlaceholder"),
          size: "small",
          disabled: state.saving || !draft || ud("name"),
          grow: 1,
        }),
        "name",
      ),
    )
    const limitRow = (rowLabel: string, ed: any, limitKey: string): any =>
      fieldRow(
        rowLabel,
        ui.field({
          editor: ed,
          placeholder:
            dv.limit && dv.limit[limitKey] != null
              ? I18n.T("field.defaultLimit", { value: String(dv.limit[limitKey]) })
              : I18n.T("field.noDefault"),
          size: "small",
          mono: true,
          disabled: state.saving || !draft || ud(limitKey),
          grow: 1,
        }),
        limitKey,
      )
    parts.push(limitRow(I18n.T("field.context"), draftContextEd, "context"))
    parts.push(limitRow(I18n.T("field.output"), draftOutputEd, "output"))
    parts.push(limitRow(I18n.T("field.input"), draftInputEd, "input"))
    parts.push(switchRow(I18n.T("field.reasoning"), draft ? draft.toggles.reasoning : false, "reasoning"))
    parts.push(switchRow(I18n.T("field.tools"), draft ? draft.toggles.tools : false, "tools"))
    parts.push(switchRow(I18n.T("field.attachment"), draft ? draft.toggles.attachment : false, "attachment"))
    parts.push(
      ui.text(
        I18n.T("field.defaultHint"),
        { ...HINT, color: "text-weaker", wrap: true },
      ),
    )
    parts.push(
      ui.row({ key: "model-actions", gap: 8, w: "full", justify: "end" }, [
        ov
          ? ui.button({
              text: I18n.T("override.delete"),
              size: "small",
              variant: "danger",
              disabled: state.busy,
              onPress: () => { void deleteOverrideRecord(ov) },
            })
          : null,
        ui.button({
          text: I18n.T("override.save"),
          size: "small",
          variant: "primary",
          disabled: state.busy || !draft,
          loading: state.saving,
          onPress: () => { void saveOverrideDraft() },
        }),
      ].filter(Boolean)),
    )
    parts.push(
      ui.row({ key: "model-details-toggle", gap: 8, w: "full" }, [
        ui.button({
          text: state.showDetails ? I18n.T("detail.hideDetails") : I18n.T("detail.showDetails"),
          size: "small",
          variant: "ghost",
          onPress: () => {
            state.showDetails = !state.showDetails
            changed.Fire()
          },
        }),
      ]),
    )
    if (state.showDetails) {
      if (ov) {
        parts.push(ui.text(I18n.T("detail.overridePatch"), { ...BODY_MED, color: "text-weak" }))
        parts.push(
          ui.text(JSON.stringify(ov, null, 2), { ...MONO, wrap: true, selectable: true }),
        )
      }
      parts.push(
        ui.text(I18n.T("detail.defaultValues"), { ...BODY_MED, color: "text-weak" }),
      )
      parts.push(
        ui.text(JSON.stringify(model.defaultValues ?? {}, null, 2), {
          ...MONO,
          wrap: true,
          selectable: true,
        }),
      )
    }
    return parts
  }

  // Times go through the app's I18n service: the interface language's own
  // date formats in local time (the app's standard — not UTC), so tables and
  // the freshness line follow the app's locale.
  function fmtTime(value?: string): string {
    if (!value) return "—"
    const ms = Date.parse(value)
    if (isNaN(ms)) return value
    return I18n.Date(ms, "dateTime")
  }

  // Relative "3 hours ago" via I18n (localized); the largest unit that reads
  // at least 1, minutes for anything under an hour.
  function fmtAgo(iso?: string): string | null {
    if (!iso) return null
    const ms = Date.parse(iso)
    if (isNaN(ms)) return null
    const elapsed = Math.max(0, Date.now() - ms)
    if (elapsed < 3_600_000) return I18n.RelativeTime(-Math.max(1, Math.floor(elapsed / 60_000)), "minute")
    if (elapsed < 86_400_000) return I18n.RelativeTime(-Math.floor(elapsed / 3_600_000), "hour")
    return I18n.RelativeTime(-Math.floor(elapsed / 86_400_000), "day")
  }

  function fmtTtl(seconds: number): string {
    if (seconds >= 3600) {
      const h = seconds / 3600
      return `${Number.isInteger(h) ? h : Math.round(h * 10) / 10}h`
    }
    return `${Math.round(seconds / 60)}m`
  }

  // Cache freshness under the tabs: explains when a Refresh in "Reuse cache"
  // mode would be a no-op and when "Bypass cache" is warranted. Relative time
  // first (localized), the absolute moment in parentheses.
  function freshnessLine(): any {
    if (state.phase !== "ready" || state.cache.length === 0) return null
    const parts = state.cache.map((e: any) => {
      const ms = e.fetchedAt ? Date.parse(e.fetchedAt) : NaN
      let fetched: string | null = null
      if (!isNaN(ms)) fetched = I18n.T("cache.fetched", { ago: fmtAgo(e.fetchedAt) ?? "", at: I18n.Date(ms, "monthDayTime") })
      else if (e.fetchedAt) fetched = I18n.T("cache.fetchedRaw", { at: e.fetchedAt })
      return [
        I18n.T("cache.entry", { provider: e.providerID, status: e.status }),
        fetched,
        e.ttlSeconds != null ? I18n.T("cache.ttl", { ttl: fmtTtl(e.ttlSeconds) }) : null,
      ]
        .filter(Boolean)
        .join(" · ")
    })
    return ui.text(I18n.T("cache.freshness", { entries: parts.join("    ") }), { ...HINT, color: "text-weaker", wrap: true })
  }

  function buildCaches(): any {
    if (state.phase === "idle" || state.phase === "loading") {
      return ui.col({ w: "full", grow: 1, align: "center", justify: "center" }, [
        ui.text(state.phase === "loading" ? I18n.T("state.loadingCaches") : I18n.T("state.empty"), {
          color: "text-weaker",
        }),
      ])
    }
    const rows = state.cache.map((e: any) => ({
      providerID: e.providerID,
      status: e.status,
      fetchedAt: fmtTime(e.fetchedAt),
      ttlSeconds: e.ttlSeconds != null ? String(e.ttlSeconds) : "—",
      modelCount: e.modelCount != null ? String(e.modelCount) : "—",
    }))
    const table = ui.table({
      key: "caches-table",
      columns: [
        { key: "providerID", title: I18n.T("cache.col.provider") },
        { key: "status", title: I18n.T("cache.col.status") },
        { key: "fetchedAt", title: I18n.T("cache.col.fetched") },
        { key: "ttlSeconds", title: I18n.T("cache.col.ttl"), align: "end" },
        { key: "modelCount", title: I18n.T("cache.col.models"), align: "end" },
      ],
      rows,
      rowKey: "providerID",
      selectedKey: state.selectedCache || undefined,
      compact: true,
      striped: true,
      stickyHeader: true,
      onRowPress: (ev: any) => {
        state.selectedCache = ev.key
        changed.Fire()
      },
    })
    const hasSelection = !!state.selectedCache
    return ui.col(
      { gap: 12, w: "full", grow: 1 },
      [
        table,
        ui.row(
          { gap: 8, w: "full" },
          [
            ui.button({
              text: I18n.T("cache.clearSelected"),
              size: "small",
              variant: "outline",
              disabled: !hasSelection || state.busy,
              onPress: () => { void clearCache(state.selectedCache) },
            }),
            ui.button({
              text: I18n.T("cache.clearAll"),
              size: "small",
              variant: "danger",
              disabled: state.busy,
              onPress: () => { void clearCache(undefined) },
            }),
          ],
        ),
      ],
    )
  }

  function buildOverrides(): any {
    if (state.phase === "idle" || state.phase === "loading") {
      return ui.col({ w: "full", grow: 1, align: "center", justify: "center" }, [
        ui.text(state.phase === "loading" ? I18n.T("state.loadingOverrides") : I18n.T("state.empty"), {
          color: "text-weaker",
        }),
      ])
    }
    const rows = state.overrides.map((o: any) => ({
      key: overrideKey(o),
      providerID: o.providerID,
      modelID: o.modelID,
      enabled: o.enabled ? I18n.T("override.stateOn") : I18n.T("override.stateOff"),
      updatedAt: fmtTime(o.updatedAt),
    }))
    const table = ui.table({
      key: "overrides-table",
      columns: [
        { key: "providerID", title: I18n.T("override.col.provider") },
        { key: "modelID", title: I18n.T("override.col.model") },
        { key: "enabled", title: I18n.T("override.col.enabled"), align: "center" },
        { key: "updatedAt", title: I18n.T("override.col.updated") },
      ],
      rows,
      rowKey: "key",
      selectedKey: state.selectedOverride || undefined,
      compact: true,
      striped: true,
      stickyHeader: true,
      onRowPress: (ev: any) => {
        state.selectedOverride = ev.key
        changed.Fire()
      },
    })

    const selected = selectedOverrideRecord()
    const detailParts: any[] = []
    if (selected) {
      detailParts.push(
        ui.text(JSON.stringify(selected.patch, null, 2), {
          ...MONO,
          wrap: true,
          selectable: true,
        }),
      )
    } else {
      detailParts.push(
        ui.text(
          rows.length === 0 ? I18n.T("override.empty") : I18n.T("override.selectOne"),
          { ...HINT, color: "text-weaker", wrap: true },
        ),
      )
    }

    const addButton = ui.button({
      text: state.saving ? I18n.T("override.saving") : I18n.T("override.save"),
      size: "small",
      variant: "primary",
      disabled: state.saving || state.busy,
      loading: state.saving,
      onPress: () => { void saveOverride() },
    })

    const form = ui.frame(
      { key: "override-form", ...CARD },
      [
        ui.text(I18n.T("override.add"), { ...BODY_MED, color: "text-weak" }),
        ui.field({
          editor: addProviderEd,
          placeholder: I18n.T("override.placeholderProvider"),
          size: "small",
          disabled: state.saving,
          onSubmit: () => { void saveOverride() },
        }),
        ui.field({
          editor: addModelEd,
          placeholder: I18n.T("override.placeholderModel"),
          size: "small",
          disabled: state.saving,
          onSubmit: () => { void saveOverride() },
        }),
        ui.field({
          editor: addPatchEd,
          placeholder: I18n.T("override.placeholderPatch"),
          // NOTE: no size here — this app build's multiline field path decodes
          // size as a number ("size must be a number, got string"), despite
          // the bundled typings saying ControlSize. Single-line fields take
          // size: "small" fine.
          multiline: true,
          mono: true,
          disabled: state.saving,
        }),
        ui.row({ gap: 8, w: "full", justify: "end" }, [addButton]),
      ],
    )

    return ui.col(
      { gap: 12, w: "full", grow: 1, scrollY: true },
      [
        table,
        selected
          ? ui.row(
              { key: "override-actions", gap: 8, w: "full" },
              [
                ui.button({
                  text: selected.enabled ? I18n.T("override.disable") : I18n.T("override.enable"),
                  size: "small",
                  variant: "outline",
                  disabled: state.busy,
                  onPress: () => { void toggleOverride() },
                }),
                ui.button({
                  text: I18n.T("override.editInForm"),
                  size: "small",
                  variant: "outline",
                  disabled: state.busy || state.saving,
                  help: I18n.T("override.editHelp"),
                  onPress: () => {
                    addProviderEd.SetText(selected.providerID)
                    addModelEd.SetText(selected.modelID)
                    addPatchEd.SetText(JSON.stringify(selected.patch, null, 2))
                    changed.Fire()
                  },
                }),
                ui.button({
                  text: I18n.T("override.deleteButton"),
                  size: "small",
                  variant: "danger",
                  disabled: state.busy,
                  onPress: () => { void deleteOverride() },
                }),
              ],
            )
          : null,
        selected ? ui.frame({ key: "override-detail", ...CARD }, detailParts) : null,
        form,
      ].filter(Boolean),
    )
  }
})