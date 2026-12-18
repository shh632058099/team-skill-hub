import { stableDigest } from "./work-dag.js";
import {
  createCapabilityDescriptor,
  createCapabilityProviderDescriptor,
  type CapabilityDescriptor,
  type CapabilityProvider,
  type CapabilityProviderDescriptor,
} from "./capability-provider.js";

export interface RegisteredCapabilityProvider {
  descriptor: CapabilityProviderDescriptor;
  /** Trusted registration metadata; never supplied by the Planner. */
  method: Readonly<Record<string, string>>;
  /** Code-backed implementation, present only for startup-registered plugins. */
  implementation?: CapabilityProvider<unknown>;
}

export interface CapabilityProviderPolicy {
  allowedProviderIds: readonly string[];
  allowedCapabilities: readonly string[];
  allowedPermissions: readonly string[];
}

export interface ResolveCapabilityProviderInput {
  capability: CapabilityDescriptor;
  resourceKind: string;
  requiredMethod?: Readonly<Record<string, string>>;
  policy: CapabilityProviderPolicy;
}

export interface ResolvedCapabilityProvider {
  provider: CapabilityProviderDescriptor;
  method: Record<string, string>;
  implementation?: CapabilityProvider<unknown>;
}

export interface CapabilityProviderRegistrySnapshot {
  providers: Array<{
    descriptor: CapabilityProviderDescriptor;
    method: Record<string, string>;
  }>;
  digest: string;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function normalizeMethod(method: Readonly<Record<string, string>>): Record<string, string> {
  const entries = Object.entries(method ?? {}).sort(([left], [right]) => left.localeCompare(right));
  if (
    entries.some(
      ([key, value]) =>
        !/^[a-z][a-z0-9._-]{0,127}$/.test(key) ||
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > 200 ||
        value.trim() !== value,
    )
  ) {
    throw new Error("CAPABILITY_PROVIDER_METHOD_INVALID");
  }
  return Object.fromEntries(entries);
}

export class CapabilityProviderRegistry {
  private readonly providers = new Map<string, RegisteredCapabilityProvider>();

  constructor(providers: readonly RegisteredCapabilityProvider[] = []) {
    for (const entry of providers) this.register(entry);
  }

  register(entry: RegisteredCapabilityProvider): void {
    if (!entry?.descriptor || !entry.descriptor.id || !entry.descriptor.digest) {
      throw new Error("CAPABILITY_PROVIDER_REGISTRATION_INVALID");
    }
    const descriptor = createCapabilityProviderDescriptor(entry.descriptor);
    if (descriptor.digest !== entry.descriptor.digest) {
      throw new Error("CAPABILITY_PROVIDER_DESCRIPTOR_TAMPERED");
    }
    if (this.providers.has(descriptor.id)) throw new Error("CAPABILITY_PROVIDER_DUPLICATE");
    if (descriptor.providerClass === "plugin" && !entry.implementation) {
      throw new Error("CAPABILITY_PLUGIN_IMPLEMENTATION_REQUIRED");
    }
    if (entry.implementation) {
      const implementationDescriptor = entry.implementation.descriptor();
      if (
        descriptor.providerClass !== "plugin" ||
        implementationDescriptor.id !== descriptor.id ||
        implementationDescriptor.version !== descriptor.version ||
        implementationDescriptor.digest !== descriptor.digest
      ) {
        throw new Error("CAPABILITY_PLUGIN_IMPLEMENTATION_MISMATCH");
      }
    }
    this.providers.set(
      descriptor.id,
      Object.freeze({
        descriptor,
        method: Object.freeze(normalizeMethod(entry.method)),
        ...(entry.implementation ? { implementation: entry.implementation } : {}),
      }),
    );
  }

  registerPlugin(implementation: CapabilityProvider<unknown>): void {
    if (!implementation || typeof implementation.descriptor !== "function") {
      throw new Error("CAPABILITY_PLUGIN_IMPLEMENTATION_INVALID");
    }
    const descriptor = implementation.descriptor();
    if (descriptor.providerClass !== "plugin") throw new Error("CAPABILITY_PLUGIN_CLASS_REQUIRED");
    this.register({ descriptor, method: {}, implementation });
  }

  getImplementation(providerId: string, version: string): CapabilityProvider<unknown> | null {
    const entry = this.providers.get(providerId);
    if (!entry || entry.descriptor.version !== version) return null;
    return entry.implementation ?? null;
  }

  snapshot(): CapabilityProviderRegistrySnapshot {
    const providers = [...this.providers.values()]
      .sort((left, right) => left.descriptor.id.localeCompare(right.descriptor.id))
      .map((entry) =>
        Object.freeze({
          descriptor: entry.descriptor,
          method: Object.freeze({ ...entry.method }),
        }),
      );
    return Object.freeze({
      providers: Object.freeze(providers) as unknown as CapabilityProviderRegistrySnapshot["providers"],
      digest: stableDigest(providers),
    });
  }

  resolve(input: ResolveCapabilityProviderInput): ResolvedCapabilityProvider {
    if (!input?.capability || !input.resourceKind || !input.policy) {
      throw new Error("CAPABILITY_PROVIDER_RESOLUTION_INVALID");
    }
    const capability = createCapabilityDescriptor(input.capability);
    if (capability.digest !== input.capability.digest) {
      throw new Error("CAPABILITY_DESCRIPTOR_TAMPERED");
    }
    const allowedProviders = new Set(sortedUnique(input.policy.allowedProviderIds ?? []));
    const allowedCapabilities = new Set(sortedUnique(input.policy.allowedCapabilities ?? []));
    const allowedPermissions = new Set(sortedUnique(input.policy.allowedPermissions ?? []));
    if (!allowedCapabilities.has(capability.id)) throw new Error("CAPABILITY_PROVIDER_NOT_FOUND");

    const eligible = [...this.providers.values()].filter((entry) => {
      const descriptor = entry.descriptor;
      if (!allowedProviders.has(descriptor.id)) return false;
      if (!descriptor.capabilities.includes(capability.id)) return false;
      if (!capability.resourceKinds.includes(input.resourceKind)) return false;
      if (descriptor.permissions.some((permission) => !allowedPermissions.has(permission))) return false;
      if (
        input.requiredMethod &&
        Object.entries(input.requiredMethod).some(([key, value]) => entry.method[key] !== value)
      ) {
        return false;
      }
      return true;
    });

    if (eligible.length === 0) throw new Error("CAPABILITY_PROVIDER_NOT_FOUND");
    if (eligible.length > 1) throw new Error("CAPABILITY_PROVIDER_AMBIGUOUS");
    const selected = eligible[0]!;
    return Object.freeze({
      provider: selected.descriptor,
      method: Object.freeze({ ...selected.method }),
      ...(selected.implementation ? { implementation: selected.implementation } : {}),
    });
  }
}
