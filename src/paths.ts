/**
 * A stable key for a file path. Windows drive paths can be written with either separator and
 * either drive-letter case (`c:\a` and `C:/a` are the same file), even in a transcript read on
 * a Unix host. Other paths are returned unchanged.
 */
export function pathKey(path: string): string {
  if (!/^[A-Za-z]:[\\/]/.test(path)) return path;
  return path[0]!.toUpperCase() + path.slice(1).replace(/\\/g, '/');
}
