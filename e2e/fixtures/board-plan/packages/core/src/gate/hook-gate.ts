import { scopeOf } from './scope';

export const gate = (path: string): boolean => scopeOf(path) !== 'secrets';
