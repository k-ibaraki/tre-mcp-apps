export interface Random {
  /** 0 より大きく 1 より小さい一様乱数 */
  uniform(): number;
  /** 標準正規分布 */
  normal(): number;
  /** 平均 1 の指数分布 */
  exponential(): number;
  /** 尺度 1 のガンマ分布。shape は 1 以上 */
  gamma(shape: number): number;
}

/** 種が同じなら、いつも同じ並びになる乱数（xoshiro128**）。計算し直したときに、変えた条件の分だけ結果が動くようにする */
export function createRandom(seed: number): Random {
  // 種が近くても並びが似ないように、かき混ぜてから使う（splitmix32）
  let mixed = seed;
  const next = () => {
    mixed = (mixed + 0x9e3779b9) | 0;
    let z = mixed;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return z ^ (z >>> 16);
  };
  let a = next();
  let b = next();
  let c = next();
  let d = next();
  const rotate = (x: number, k: number) => (x << k) | (x >>> (32 - k));

  function uniform(): number {
    const result = Math.imul(rotate(Math.imul(b, 5), 7), 9) >>> 0;
    const t = b << 9;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= t;
    d = rotate(d, 11);
    return (result + 0.5) / 2 ** 32;
  }

  let spare: number | undefined;
  /** 極座標法。2 つずつできるので、片方は次に使う */
  function normal(): number {
    if (spare !== undefined) {
      const value = spare;
      spare = undefined;
      return value;
    }
    for (;;) {
      const x = 2 * uniform() - 1;
      const y = 2 * uniform() - 1;
      const s = x * x + y * y;
      if (s < 1) {
        const scale = Math.sqrt((-2 * Math.log(s)) / s);
        spare = y * scale;
        return x * scale;
      }
    }
  }

  /** Marsaglia と Tsang の方法 */
  function gamma(shape: number): number {
    const size = shape - 1 / 3;
    const spread = 1 / Math.sqrt(9 * size);
    for (;;) {
      const x = normal();
      const v = (1 + spread * x) ** 3;
      if (
        v > 0 &&
        Math.log(uniform()) < x * x * 0.5 + size * (1 - v + Math.log(v))
      ) {
        return size * v;
      }
    }
  }

  return {
    uniform,
    normal,
    exponential: () => -Math.log(uniform()),
    gamma,
  };
}
