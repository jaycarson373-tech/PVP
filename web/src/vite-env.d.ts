/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_PVP?: string;
  readonly VITE_PVP_FROM?: string;
  readonly VITE_BURN_ENGINE?: string;
  readonly VITE_PVP_TOKEN?: string;
  readonly VITE_ELYSIUM_RPC?: string;
}
interface ImportMeta { readonly env: ImportMetaEnv }
