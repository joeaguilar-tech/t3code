import { useAtomValue } from "@effect/atom-react";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  requestInSession,
  runStreamInSession,
  subscribeDynamicMapped,
} from "@t3tools/client-runtime/rpc";
import { environmentRpcCommandPermissionsLayer } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PanePlacementReply } from "@t3tools/contracts/panePlacement";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { createPanePlacementClient } from "../../lib/panePlacementClient";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentIdentities } from "../../state/environments";
import { prepareAgentPanePlacement } from "../../state/panePlacement";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

const placementPermissions = environmentRpcCommandPermissionsLayer(
  connectionAtomRuntime,
  appAtomRegistry,
);

const placementStream = subscribeDynamicMapped(
  WS_METHODS.subscribePanePlacement,
  () => Effect.succeed({}),
  (session) => {
    const respond = (reply: PanePlacementReply) =>
      requestInSession(session, WS_METHODS.respondPanePlacement, reply);
    const client = createPanePlacementClient(prepareAgentPanePlacement, (claimId) =>
      respond({ kind: "confirm-commit", claimId }),
    );
    return runStreamInSession(session, WS_METHODS.subscribePanePlacement, {}).pipe(
      Stream.tap((event) =>
        Effect.gen(function* () {
          const reply = yield* client.receive(event);
          if (reply === undefined) return;
          if (!(yield* respond(reply))) yield* client.release(reply.claimId);
        }),
      ),
      Stream.merge(client.revocations.pipe(Stream.tap(respond), Stream.drain), {
        haltStrategy: "left",
      }),
      Stream.ensuring(client.dispose),
      Stream.provide(placementPermissions),
    );
  },
  { onExpectedFailure: () => Effect.void, retryExpectedFailureAfter: "1 second" },
);

const placementConnection = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* Stream.runDrain(registry.followStream(environmentId, placementStream));
      }),
    )
    .pipe(Atom.setIdleTTL(0), Atom.withLabel(`pane-placement:${environmentId}`)),
);

function PlacementSubscription({ environmentId }: { readonly environmentId: EnvironmentId }) {
  useAtomValue(placementConnection(environmentId));
  return null;
}

function PlacementEnvironment({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return allowed && config?.panePlacement === true ? (
    <PlacementSubscription environmentId={environmentId} />
  ) : null;
}

export function PanePlacementConnections() {
  const environments = useEnvironmentIdentities();
  return environments.map(({ environmentId }) => (
    <PlacementEnvironment key={environmentId} environmentId={environmentId} />
  ));
}
