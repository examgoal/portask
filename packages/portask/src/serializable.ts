type Leaf = string | number | bigint | boolean | null | undefined | Date | Uint8Array

type IsAny<T> = 0 extends 1 & T ? true : false

/**
 * `true` when every part of `T` survives being stored and read back.
 * `any`, `unknown` and anything nested deeper than six levels, which includes types that refer to
 * themselves, are allowed here and checked at run time instead.
 */
export type IsSerializable<T, Depth extends 0[] = []> =
  IsAny<T> extends true
    ? true
    : unknown extends T
      ? true
      : [T] extends [Leaf | void]
        ? true
        : Depth["length"] extends 6
          ? true
          : false extends PartIsSerializable<T, [...Depth, 0]>
            ? false
            : true

type PartIsSerializable<T, Depth extends 0[]> = T extends Leaf | void
  ? true
  : T extends symbol | ((...args: never[]) => unknown)
    ? false
    : T extends ReadonlyMap<infer K, infer V>
      ? IsSerializable<K, Depth> extends true
        ? IsSerializable<V, Depth>
        : false
      : T extends ReadonlySet<infer V>
        ? IsSerializable<V, Depth>
        : T extends readonly (infer V)[]
          ? IsSerializable<V, Depth>
          : T extends object
            ? false extends { [K in keyof T]-?: IsSerializable<T[K], Depth> }[keyof T]
              ? false
              : true
            : true

/**
 * Intersect a callback with this to reject results that can't be stored. The property name is
 * what TypeScript prints, so it reads as the error message.
 */
export type RequireSerializable<T> =
  IsSerializable<T> extends true
    ? unknown
    : { "This result can't be stored. Return plain data, without functions, symbols or class instances": T }
