import { mSource, msg } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";

export function resolveMobileStageLabel(
  appVariant: unknown,
  override?: unknown,
  resolve: MessageResolver = mSource,
): string | null {
  if (typeof override === "string" && override.length > 0) return override;
  if (appVariant === "development") return resolve(msg({ context: "app build stage label" })`Dev`);
  if (appVariant === "preview") return resolve(msg({ context: "app build stage label" })`Nightly`);
  return null;
}
