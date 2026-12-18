export class MaasPluginError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "MaasPluginError";
    this.code = options.code ?? "MAAS_ERROR";
    this.status = options.status;
    this.businessCode = options.businessCode;
    this.reqMsgId = options.reqMsgId;
    this.retryable = options.retryable === true;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function isMaasPluginError(error) {
  return error instanceof MaasPluginError;
}
