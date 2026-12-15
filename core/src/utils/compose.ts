const compose =
  <T>(...funcs: Array<(arg: T) => T>) =>
  (arg: T) =>
    funcs.reduceRight((acc, fn) => fn(acc), arg)

export default compose
