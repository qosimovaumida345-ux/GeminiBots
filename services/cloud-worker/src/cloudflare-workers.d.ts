declare module 'cloudflare:workers' {
  export class WorkflowEntrypoint<Env = unknown, Params = unknown> {
    protected env: Env;
    protected ctx: { waitUntil(p: Promise<unknown>): void };
    constructor(ctx?: any, env?: Env);
    run(event: { payload: Params; timestamp: Date; instanceId: string }, step: any): Promise<unknown>;
  }
}
