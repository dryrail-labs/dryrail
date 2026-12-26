export type FaultMode = "card_declined" | "timeout" | "500" | "out_of_stock";

export interface FaultRule {
  readonly mode: FaultMode;
  readonly tool?: string | undefined;
  readonly failOnNthCall?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export class FaultInjector {
  private rule: FaultRule | null = null;
  private callCount = 0;

  setRule(rule: FaultRule | null): void {
    this.rule = rule;
    this.callCount = 0;
  }

  getState(): { readonly rule: FaultRule | null; readonly callCount: number } {
    return { rule: this.rule, callCount: this.callCount };
  }

  reset(): void {
    this.rule = null;
    this.callCount = 0;
  }

  /**
   * Evaluates whether the current tool call should fail based on HTTP headers or armed rules.
   */
  evaluate(toolName: string | undefined, headers: Headers): FaultRule | null {
    const headerMode = headers.get("x-fixture-fail") as FaultMode | null;
    const headerTool = headers.get("x-fixture-fail-tool") ?? undefined;
    const headerNthRaw = headers.get("x-fixture-fail-on-call");
    const headerTimeoutRaw = headers.get("x-fixture-timeout-ms");

    if (headerMode !== null) {
      if (headerTool !== undefined && toolName !== undefined && headerTool !== toolName) {
        return null;
      }
      const nth = headerNthRaw !== null ? Number(headerNthRaw) : undefined;
      if (nth !== undefined && Number.isFinite(nth)) {
        this.callCount += 1;
        if (this.callCount !== nth) {
          return null;
        }
      }
      return {
        mode: headerMode,
        tool: headerTool,
        failOnNthCall: nth,
        timeoutMs: headerTimeoutRaw !== null ? Number(headerTimeoutRaw) : 50,
      };
    }

    if (this.rule === null) {
      return null;
    }

    if (this.rule.tool !== undefined && toolName !== undefined && this.rule.tool !== toolName) {
      return null;
    }

    this.callCount += 1;
    if (this.rule.failOnNthCall !== undefined && this.callCount !== this.rule.failOnNthCall) {
      return null;
    }

    return this.rule;
  }
}
