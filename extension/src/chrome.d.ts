/** Minimal ambient surface of the Chrome extension API used by this extension (no @types/chrome dependency). */
declare namespace chrome {
  namespace storage {
    const local: {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      /** Who may use this storage area: with TRUSTED_CONTEXTS, content scripts may not. */
      setAccessLevel(options: { accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }): Promise<void>;
    };
  }
  namespace runtime {
    /** This extension's id. */
    const id: string;
    function sendMessage(message: unknown): Promise<unknown>;
    const onMessage: {
      addListener(
        listener: (message: unknown, sender: { id?: string; url?: string; tab?: { url?: string } } | undefined, sendResponse: (response: unknown) => void) => boolean | void,
      ): void;
    };
  }
  namespace permissions {
    function request(permissions: { origins: string[] }): Promise<boolean>;
  }
}
