type Leaf = string | number | bigint | boolean | null | undefined | Date | Uint8Array

type IsAny<T> = 0 extends 1 & T ? true : false

/**
 * `true` when every part of `T` survives being stored and read back.
 * `any` and `unknown` are allowed here and checked at run time instead.
 */
export type IsSerializable<T> =
  IsAny<T> extends true
    ? true
    : unknown extends T
      ? true
      : [T] extends [Leaf | void]
        ? true
        : false extends PartIsSerializable<T>
          ? false
          : true

type PartIsSerializable<T> = T extends Leaf | void
  ? true
  : T extends symbol | ((...args: never[]) => unknown)
    ? false
    : T extends ReadonlyMap<infer K, infer V>
      ? IsSerializable<K> extends true
        ? IsSerializable<V>
        : false
      : T extends ReadonlySet<infer V>
        ? IsSerializable<V>
        : T extends readonly (infer V)[]
          ? IsSerializable<V>
          : T extends object
            ? false extends { [K in keyof T]-?: IsSerializable<T[K]> }[keyof T]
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
