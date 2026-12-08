export interface IntentRecord {
  ts: string;
  /** Raw user/model goal for the log only — never used to decide. */
  goal: string;
  cluster_id: string;
  endpointId: string;
  argKeys: string[];
  writes: boolean;
}

export interface PromoteParam {
  name: string;
  type: "string" | "number" | "boolean";
  required: boolean;
  describe: string;
}

export interface CompiledPlan {
  name: string;
  title: string;
  description: string;
  write: boolean;
  endpointId: string;
  params: PromoteParam[];
  argTemplate: Record<string, string>;
  cluster: string;
  hits: number;
  createdAt: string;
  lastUsedAt: string;
}

export interface PromoteSkeleton {
  name: string;
  title: string;
  description: string;
  endpoint_id: string;
  cluster_id: string;
  params: PromoteParam[];
  arg_template: Record<string, string>;
}

export interface PromoteHint {
  cluster_id: string;
  hits: number;
  traces: IntentRecord[];
  skeleton: PromoteSkeleton;
  hint: string;
}
