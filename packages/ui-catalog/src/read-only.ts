import { createContext } from "react";

/** True inside a read-only CatalogSurface. Components that offer actions leave their buttons out. */
export const SurfaceReadOnlyContext = createContext(false);
