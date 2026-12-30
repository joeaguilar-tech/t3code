import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const DispatchAdmission = Context.Reference<
  | {
      readonly commands: ReadonlySet<CommandId>;
      readonly check: Effect.Effect<void, OrchestratorMcpFailure>;
    }
  | undefined
>("t3/orchestration-v2/DispatchAdmission", { defaultValue: () => undefined });

export const checkDispatchAdmission = Effect.fn("orchestrationV2.checkDispatchAdmission")(
  function* (commandId: CommandId) {
    const admission = yield* DispatchAdmission;
    if (admission?.commands.has(commandId)) yield* admission.check;
  },
);
