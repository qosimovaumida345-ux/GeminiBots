export class WorkflowEntrypoint<Env = unknown, Params = unknown> {
  protected env: Env;
  protected ctx: { waitUntil(p: Promise<unknown>): void };

  constructor(ctx: any = { waitUntil: () => {} }, env: Env = {} as Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
