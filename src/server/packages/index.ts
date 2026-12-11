// Public entry of the packages module.
export { detectPackages, manifestNames, matchDirectories } from './detect.ts';
export type { DetectInput, PackageKind, WorkspacePackage } from './detect.ts';
export { createResolver, importSpecifiers, packageEdges } from './resolve.ts';
export type { PackageEdge, PackageResolver, TsconfigInfo } from './resolve.ts';
