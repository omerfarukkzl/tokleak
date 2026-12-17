import { describe, expect, it } from 'vitest';
import { pathKey } from '../src/paths';

describe('pathKey', () => {
  it('normalizes the separators and drive letter of Windows paths', () => {
    expect(pathKey('c:\\Users\\me\\app.ts')).toBe('C:/Users/me/app.ts');
    expect(pathKey('C:/Users/me/app.ts')).toBe('C:/Users/me/app.ts');
    expect(pathKey('d:/x')).toBe(pathKey('D:\\x'));
  });

  it('leaves other paths alone', () => {
    expect(pathKey('/src/App.ts')).toBe('/src/App.ts');
    expect(pathKey('src\\app.ts')).toBe('src\\app.ts');
    expect(pathKey('~/a')).toBe('~/a');
  });
});
