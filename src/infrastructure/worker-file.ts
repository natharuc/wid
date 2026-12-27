// Workers run from compiled files in an installation and from sources during development.
export const workerFile = (name: string, base: string) =>
  new URL(`./${name}.${base.endsWith('.ts') ? 'ts' : 'js'}`, base);
