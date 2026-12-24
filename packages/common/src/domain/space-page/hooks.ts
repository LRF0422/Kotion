import { useOptionalService, useService } from "../../hooks/use-service";
import type { SpaceCloudService, SpacePageService } from "./operations";

export const useSpacePageService = (): SpacePageService => useService("spacePageService");

export const useOptionalSpacePageService = (): SpacePageService | undefined =>
    useOptionalService("spacePageService");

/** Optional cloud-only collaboration module (members, invitations, shares). */
export const useCloudSpaceService = (): SpaceCloudService => useService("spaceCloudService");

export const useOptionalCloudSpaceService = (): SpaceCloudService | undefined =>
    useOptionalService("spaceCloudService");
