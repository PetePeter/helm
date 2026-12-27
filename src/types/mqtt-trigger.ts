/**
 * MQTT trigger types — an owner-authored rule maps a topic filter to a prompt
 * delivered to a session. See docs/mqtt-triggers.md.
 */

export interface MqttBrokerConfig {
  /** Off by default: no connection is made until the owner enables it. */
  enabled: boolean;
  /** e.g. mqtt://homeassistant.local:1883 */
  url: string;
  username?: string;
  password?: string;
}

/** Deliver into a named existing session. */
export interface MqttSessionTarget {
  kind: 'session';
  sessionId: string;
}

/**
 * Spawn a session of `cliType` in `dirPath`. With `reuse`, the rule keeps its
 * spawned session (`ownSessionId`) and sends later triggers there while it lives.
 */
export interface MqttSpawnTarget {
  kind: 'spawn';
  cliType: string;
  dirPath: string;
  reuse: boolean;
  ownSessionId?: string;
}

export type MqttRuleTarget = MqttSessionTarget | MqttSpawnTarget;

/**
 * What happens to a session-bound rule when its session closes:
 * `delete` (pinned) removes the rule; `respawn` (bound) stores it as a reuse
 * spawn target seeded with the session, so the next trigger spawns the same
 * CLI type in the same folder and rebinds to it.
 */
export type MqttOnClose = 'delete' | 'respawn';

/** Input-only form of a session target; `respawn` is persisted as a spawn target. */
export interface MqttSessionTargetInput extends MqttSessionTarget {
  onClose?: MqttOnClose;
}

export interface MqttRule {
  id: string;
  name: string;
  /** MQTT topic filter; `+` and `#` wildcards. */
  topic: string;
  /** Owner-authored template; `{topic}`, `{payload}`, `{payload.a.b}` placeholders. */
  prompt: string;
  target: MqttRuleTarget;
  /** Triggers arriving sooner than this after the last fired one are dropped. */
  minIntervalMs: number;
  enabled: boolean;
  createdAt: number;
  lastFiredAt?: number;
}

export interface CreateMqttRuleParams {
  name: string;
  topic: string;
  prompt: string;
  target: MqttSessionTargetInput | Omit<MqttSpawnTarget, 'ownSessionId'>;
  minIntervalMs?: number;
  enabled?: boolean;
}

export type UpdateMqttRuleParams = Partial<CreateMqttRuleParams>;

export interface MqttTriggerState {
  broker: MqttBrokerConfig;
  rules: MqttRule[];
}

export type MqttConnectionStatus = 'disabled' | 'connecting' | 'connected' | 'error';

/** What the renderer sees: the broker without its password. */
export interface MqttSnapshot {
  broker: Omit<MqttBrokerConfig, 'password'> & { hasPassword: boolean };
  status: MqttConnectionStatus;
  rules: MqttRule[];
}

/** Inferred payload shape: JSON key paths usable as `{payload.a.b}`, or a scalar kind. */
export type MqttPayloadShape =
  | { type: 'json'; paths: Array<{ path: string; type: string }> }
  | { type: 'string' | 'number' | 'empty' };

/** One topic seen during a discovery scan. Samples are untrusted publisher data. */
export interface MqttTopicInfo {
  topic: string;
  count: number;
  retained: boolean;
  sample: string;
  shape: MqttPayloadShape;
  /** Known only from a published example (count 0): nothing live was seen on this topic during the scan. */
  example?: true;
}
