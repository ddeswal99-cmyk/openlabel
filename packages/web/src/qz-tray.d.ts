/** Minimal typings for the `qz-tray` npm package (UMD, no bundled types). */
declare module 'qz-tray' {
  export interface QzPrinterConfig {
    copies?: number;
    dpi?: number;
    density?: string;
    jobName?: string;
    colorType?: string;
    interpolation?: string;
    forceRaw?: boolean;
    altPrinting?: boolean;
    size?: { width: number; height: number };
    units?: string;
    spool?: { end?: string; size?: number };
    encoding?: string;
    [key: string]: unknown;
  }
  export interface QzTrayApi {
    version: string;
    websocket: {
      connect(options?: { host?: string | string[]; retries?: number; delay?: number; usingSecure?: boolean }): Promise<unknown>;
      disconnect(): Promise<unknown>;
      isActive(): boolean;
    };
    api: {
      getVersion(options?: Record<string, unknown>): Promise<string>;
    };
    printers: {
      find(query?: string): Promise<string | string[]>;
      getDefault(): Promise<string>;
      details(): Promise<Array<Record<string, unknown>>>;
      startListening(printer?: string | null, options?: Record<string, unknown>): Promise<unknown>;
      stopListening(): Promise<unknown>;
      getStatus(): Promise<unknown>;
      setPrinterCallbacks(callback: (evt: Record<string, unknown>) => void): void;
    };
    configs: {
      create(printer?: string | { host?: string; port?: number; file?: string } | null, options?: QzPrinterConfig): unknown;
    };
    print(configs: unknown, data: unknown[]): Promise<unknown>;
    serial: {
      findPorts(): Promise<string[]>;
      openPort(port: string, options?: Record<string, unknown>): Promise<unknown>;
      closePort(port: string): Promise<unknown>;
      setSerialCallbacks(callback: (evt: { type?: string; portName?: string; output?: string; exception?: unknown }) => void): void;
    };
    security: {
      setCertificatePromise(handler: (() => Promise<string>) | ((resolve: (v: string) => void, reject: (e: unknown) => void) => void), options?: { rejectOnFailure?: boolean }): void;
      setSignaturePromise(factory: (toSign: string) => Promise<string>): void;
      setSignatureAlgorithm(algorithm: string): void;
    };
  }
  const qz: QzTrayApi;
  export default qz;
}
