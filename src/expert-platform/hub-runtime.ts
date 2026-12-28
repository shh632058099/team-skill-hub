import path from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { ExpertTaskStore } from "./task-store.js";
import { PersistentWorkerRegistry } from "./persistent-worker-registry.js";
import { startExpertWorkerGrpcServer } from "./grpc-transport.js";
import { ExpertStore } from "./expert-store.js";
import { WorkOrchestrationStore } from "./work-orchestration-store.js";
import { WorkPublicationStore } from "./work-publication-store.js";
import { WorkChangeRequestStore } from "./work-change-request-store.js";
import { WorkspaceRecoveryArtifactStore } from "./workspace-recovery-artifact-store.js";
import { WorkspaceRestoreRecordStore } from "./workspace-restore-record-store.js";

export async function startExpertHubRuntimeFromEnv(
  env: Record<string, string | undefined>,
): Promise<{ address: string; close(): Promise<void> } | null> {
  const runtimeDb = env.EXPERT_RUNTIME_DB?.trim();
  const grpcAddress = env.EXPERT_GRPC_ADDRESS?.trim();
  // Expert DB is also used by MCP/Admin without starting the Worker gRPC listener.
  // gRPC remains explicitly opt-in; if requested, it requires the shared runtime DB.
  if (!grpcAddress) return null;
  if (!runtimeDb) throw new Error("INVALID_EXPERT_HUB_CONFIG");

  const registryDb =
    env.EXPERT_WORKER_REGISTRY_DB?.trim() || path.join(path.dirname(runtimeDb), "expert-workers.sqlite");

  const caPath = env.EXPERT_GRPC_TLS_CA_PATH?.trim();
  const certPath = env.EXPERT_GRPC_TLS_CERT_PATH?.trim();
  const keyPath = env.EXPERT_GRPC_TLS_KEY_PATH?.trim();
  const tlsCount = [caPath, certPath, keyPath].filter(Boolean).length;
  if (tlsCount !== 0 && tlsCount !== 3) throw new Error("INVALID_EXPERT_HUB_CONFIG");

  const tasks = new ExpertTaskStore(runtimeDb);
  const experts = new ExpertStore(runtimeDb);
  const workStore = new WorkOrchestrationStore(runtimeDb);
  const publicationStore = new WorkPublicationStore(runtimeDb);
  const changeRequestStore = new WorkChangeRequestStore(runtimeDb);
  const workers = new PersistentWorkerRegistry(registryDb);
  try {
    const bootstrapToken = env.EXPERT_WORKER_BOOTSTRAP_TOKEN?.trim() || undefined;
    const bootstrapAutoApprove = env.EXPERT_WORKER_BOOTSTRAP_AUTO_APPROVE?.trim() === "true";
    const bootstrapAllowedCapabilities = (env.EXPERT_WORKER_BOOTSTRAP_ALLOWED_CAPABILITIES ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (
      (bootstrapToken && bootstrapToken.length < 32) ||
      (bootstrapAutoApprove && (!bootstrapToken || bootstrapAllowedCapabilities.length === 0))
    ) {
      throw new Error("INVALID_WORKER_BOOTSTRAP_CONFIG");
    }
    const recoveryRoot =
      env.EXPERT_RECOVERY_ARTIFACT_ROOT?.trim() ||
      path.join(path.dirname(runtimeDb), "workspace-recovery-artifacts");
    const recoveryUploadRoot =
      env.EXPERT_RECOVERY_UPLOAD_ROOT?.trim() ||
      path.join(path.dirname(runtimeDb), "workspace-recovery-uploads");
    mkdirSync(recoveryUploadRoot, { recursive: true, mode: 0o700 });
    const recoveryArtifactStore = new WorkspaceRecoveryArtifactStore(recoveryRoot);
    const restoreRecordStore = new WorkspaceRestoreRecordStore(
      path.join(path.dirname(runtimeDb), "workspace-restore-records.sqlite"),
    );

    const server = await startExpertWorkerGrpcServer(tasks, workers, grpcAddress, {
      experts,
      workStore,
      publicationStore,
      changeRequestStore,
      recoveryArtifactStore,
      recoveryUploadRoot,
      restoreRecordStore,
      ...(bootstrapToken ? { bootstrapToken } : {}),
      bootstrapAutoApprove,
      bootstrapAllowedCapabilities,
      ...(tlsCount === 3
        ? {
            tls: {
              ca: readFileSync(caPath!),
              cert: readFileSync(certPath!),
              key: readFileSync(keyPath!),
              requireClientCertificate: true,
            },
          }
        : {}),
    });
    return {
      address: server.address,
      close: async () => {
        await server.close();
        restoreRecordStore.close();
        tasks.close();
        experts.close();
        workStore.close();
        publicationStore.close();
        changeRequestStore.close();
        workers.close();
      },
    };
  } catch (error) {
    tasks.close();
    experts.close();
    workStore.close();
    publicationStore.close();
    changeRequestStore.close();
    workers.close();
    throw error;
  }
}
