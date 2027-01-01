/**
 * pi-bolt-relay extension entrypoint.
 *
 * The factory performs zero I/O, spawns, and timers, and loads no relay
 * module beyond this entrypoint: it registers only the `--relay` flag,
 * the read-only-messages capability, and lightweight listeners. The
 * controller (and UI) modules are lazy-imported inside `session_start`
 * only when the session actually activates relay mode (explicit
 * `--relay` or a remembered relay persona), so dormant sessions pay
 * nothing beyond this gate check. All mutable state lives in the
 * factory closure for clean compiled-in `/reload`. The activation gate
 * helpers below live here (not in the controller) precisely so the
 * dormant path never needs to load the controller module.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { RelayController } from "./controller.js";

export const RELAY_FLAG = "relay";
export const RELAY_PERSONA_ENTRY_TYPE = "pi-bolt-relay.persona";

export function readRememberedPersonaSlug(
  branchEntries:
    | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
    | undefined,
): string | undefined {
  if (!branchEntries) return undefined;
  let slug: string | undefined;
  for (const entry of branchEntries) {
    if (
      entry &&
      (entry as { type?: unknown }).type === "custom" &&
      (entry as { customType?: unknown }).customType === RELAY_PERSONA_ENTRY_TYPE
    ) {
      const data = (entry as { data?: unknown }).data as { slug?: unknown } | undefined;
      if (data && typeof data.slug === "string" && data.slug.trim().length > 0) {
        slug = data.slug.trim();
      }
    }
  }
  return slug;
}

function shouldActivateRelay(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
  let explicit = false;
  try {
    explicit = pi.getFlag(RELAY_FLAG) === true;
  } catch {
    explicit = false;
  }
  if (explicit) return true;
  const branchEntries = ctx.sessionManager.getBranch?.() as
    | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
    | undefined;
  return readRememberedPersonaSlug(branchEntries) !== undefined;
}

export default function relayExtension(pi: ExtensionAPI): void {
  pi.registerFlag(RELAY_FLAG, {
    type: "boolean",
    default: false,
    description:
      "Activate relay mode: foreground @lead coordinator persona, relay_* tools, and (in trusted projects) background process supervision",
  });
  // Declared in package.json (`"messages": "read-only"`); also register
  // programmatically when the host supports it (pi-bolt does; the npm
  // 1.10.0 type surface predates the method, hence the structural check).
  const capabilitiesHost = pi as ExtensionAPI & {
    registerCapabilities?: (capabilities: { messagesReadOnly?: boolean }) => void;
  };
  capabilitiesHost.registerCapabilities?.({ messagesReadOnly: true });

  let controller: RelayController | undefined;
  let uiHandle: { refreshFooter(): void } | undefined;
  let controllerModulePromise: Promise<typeof import("./controller.js")> | undefined;
  let uiModulePromise: Promise<typeof import("./ui.js")> | undefined;

  const loadControllerModule = (): Promise<typeof import("./controller.js")> => {
    controllerModulePromise ??= import("./controller.js");
    return controllerModulePromise;
  };
  const loadUiModule = (): Promise<typeof import("./ui.js")> => {
    uiModulePromise ??= import("./ui.js");
    return uiModulePromise;
  };

  pi.on("session_start", async (_event, ctx) => {
    await controller?.dispose();
    controller = undefined;
    uiHandle = undefined;
    if (!shouldActivateRelay(pi, ctx)) {
      return;
    }
    const controllerModule = await loadControllerModule();
    const created = new controllerModule.RelayController(pi, {
      typebox: Type,
      onStateChange: () => {
        uiHandle?.refreshFooter();
      },
    });
    const active = await created.activate(ctx, _event.reason);
    if (!active) {
      controller = undefined;
      return;
    }
    controller = created;
    const uiModule = await loadUiModule();
    uiHandle = uiModule.registerRelayUi(pi, created);
    uiHandle.refreshFooter();
  });

  pi.on("session_shutdown", async () => {
    await controller?.dispose();
    controller = undefined;
    uiHandle = undefined;
  });

  pi.on("resources_discover", (_event, ctx) => {
    return controller?.onResourcesDiscover(ctx);
  });

  pi.on("input", (event) => {
    if (event.source !== "extension") {
      controller?.onHumanInput();
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    return controller?.onBeforeAgentStart(event, ctx);
  });

  pi.on("agent_before_settle", (event, _ctx) => {
    return controller?.onAgentBeforeSettle(event.entries);
  });

  pi.on("agent_settled", (event, ctx) => {
    controller?.onAgentSettled(event.aborted, ctx);
  });

  pi.on("tool_execution_start", (event) => {
    controller?.onToolExecutionStart(event);
  });

  pi.on("tool_execution_end", (event) => {
    controller?.onToolExecutionEnd(event);
  });
}
