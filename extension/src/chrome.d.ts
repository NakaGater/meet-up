/** Minimal ambient surface of the Chrome extension API used by this extension (no @types/chrome dependency). */
declare namespace chrome {
  namespace storage {
    const local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  }
  namespace runtime {
    /** This extension's id. */
    const id: string;
    function sendMessage(message: unknown): Promise<unknown>;
    const onMessage: {
      addListener(
        listener: (message: unknown, sender: { id?: string } | undefined, sendResponse: (response: unknown) => void) => boolean | void,
      ): void;
    };
  }
  namespace permissions {
    function request(permissions: { origins: string[] }): Promise<boolean>;
  }
}
