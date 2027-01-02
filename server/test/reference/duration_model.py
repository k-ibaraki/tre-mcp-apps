"""duration-model.ts と突き合わせるための、別の実装（docs/calculation.md の「1 件ごとの日数と工数」）。

全部の値を 1 つの行列で表し、numpy でまとめて選ぶ。遅いが、式をそのまま書ける。
使い方: python3 duration_model.py > duration-model.json（numpy が要る）
"""

import json
import math

import numpy as np

COUNT = 100_000
BURN_IN = 2_000
OFFSET = 1 / 24
MIN_DAYS = 1 / 24
NAMES = ["A", "B", "C"]
rng = np.random.default_rng(1)


def make_units():
    """実績。A は 25 件で遅くなっていき、B は 12 件、C は 1 件。大きさは 3 段階"""
    units = []
    for project, count, base in [("A", 25, 0.5), ("B", 12, 1.5), ("C", 1, 0.0)]:
        for i in range(count):
            size = (i * 2 + i // 3) % 3
            scheduled = project == "B" and i % 4 == 0
            wave = math.sin(i * 2.4) * 1.1
            trend = 0.04 * i if project == "A" else 0
            log = base + 0.9 * (size - 1) + trend + wave - (1.2 if scheduled else 0)
            units.append(
                {
                    "project": project,
                    "sizeClass": size,
                    "isScheduledPr": scheduled,
                    "durationDays": round(math.exp(log), 4),
                    "endedAt": f"2026-{1 + i // 5:02d}-{1 + (i % 5) * 5:02d}T00:00:00Z",
                }
            )
    return units


def inverse_gamma(shape, scale):
    return scale / rng.gamma(shape)


def sample(units, count):
    """実績と矛盾しない値の組を、count 組取り出す"""
    names = NAMES
    y = np.log([max(u["durationDays"], MIN_DAYS) + OFFSET for u in units])
    n = len(units)

    # 時期の番号。同じ案件の中で、新しいほうから 10 件ずつ。
    # 上の実績には終了日時が同じものが無いので、それを同じ時期に入れる決まりは書いていない
    periods = []  # (案件, その案件での順番)
    period_of = [0] * n
    for p, name in enumerate(names):
        members = [i for i, u in enumerate(units) if u["project"] == name]
        members.sort(key=lambda i: units[i]["endedAt"], reverse=True)
        blocks = [members[k : k + 10] for k in range(0, len(members), 10)][::-1]
        for t, block in enumerate(blocks):
            for i in block:
                period_of[i] = len(periods)
            periods.append((p, t))

    # 値の並び: 共通の基準値, 案件ごとの基準値, 時期による変動, 小→中の差, 中→大の差, 定期的な自動 PR の影響
    P, T = len(names), len(periods)
    size = 1 + P + T + 3
    design = np.zeros((n, size))
    for i, u in enumerate(units):
        design[i, 1 + periods[period_of[i]][0]] = 1
        design[i, 1 + P + period_of[i]] = 1
        if u["sizeClass"] == 0:
            design[i, 1 + P + T] = -1
        if u["sizeClass"] == 2:
            design[i, 1 + P + T + 1] = 1
        if u["isScheduledPr"]:
            design[i, 1 + P + T + 2] = 1

    links = [k for k in range(1, T) if periods[k][0] == periods[k - 1][0]]
    lasts = [max(k for k in range(T) if periods[k][0] == p) for p in range(P)]
    grid = np.linspace(0, 0.95, 39)
    tau2, v, s2, rho = 0.5, 0.5, 1.0, 0.5

    for step in range(BURN_IN + count):
        covariance = np.zeros((size, size))
        covariance[: 1 + P, : 1 + P] = 9
        covariance[range(1, 1 + P), range(1, 1 + P)] += tau2
        for a in range(T):
            for b in range(T):
                if periods[a][0] == periods[b][0]:
                    covariance[1 + P + a, 1 + P + b] = v * rho ** abs(periods[a][1] - periods[b][1])
        covariance[1 + P + T, 1 + P + T] = covariance[2 + P + T, 2 + P + T] = 0.49
        covariance[3 + P + T, 3 + P + T] = 2.25
        mean = np.zeros(size)
        mean[: 1 + P] = y.mean()
        mean[1 + P + T : 3 + P + T] = 0.7

        # 事前分布から選んだ値を、実績との差の分だけ動かす
        prior = mean + np.linalg.cholesky(covariance + 1e-10 * np.eye(size)) @ rng.standard_normal(size)
        gain = covariance @ design.T
        fake = design @ prior + math.sqrt(s2) * rng.standard_normal(n)
        theta = prior + gain @ np.linalg.solve(design @ gain + s2 * np.eye(n), y - fake)

        mu, b, u = theta[0], theta[1 : 1 + P], theta[1 + P : 1 + P + T]
        small, large, scheduled = theta[1 + P + T :]
        residual = y - design @ theta
        s2 = inverse_gamma(2 + n / 2, 3 + residual @ residual / 2)
        tau2 = inverse_gamma(2 + P / 2, 0.5 + ((b - mu) ** 2).sum() / 2)
        squares = sum(u[k] ** 2 if k not in links else (u[k] - rho * u[k - 1]) ** 2 / (1 - rho**2) for k in range(T))
        v = inverse_gamma(2 + T / 2, 0.5 + squares / 2)
        density = np.zeros(len(grid))
        for k in links:
            spread = v * (1 - grid**2)
            density += -0.5 * np.log(spread) - (u[k] - grid * u[k - 1]) ** 2 / (2 * spread)
        weight = np.exp(density - density.max())
        rho = rng.choice(grid, p=weight / weight.sum())
        if step >= BURN_IN:
            yield mu, tau2, v, rho, s2, small, large, scheduled, b, [u[k] for k in lasts], residual


def main():
    units = make_units()
    names, n = NAMES, len(units)
    targets = {f"{project}-{size_class}-{order}": [] for project in ["A", "B", "C", "new"] for size_class in range(3) for order in [1, 15]}
    parameters = {k: [] for k in ["commonBaseline", "baselineSd", "periodSd", "periodCorrelation", "residualSd", "small", "large", "scheduledPrEffect"]}
    for mu, tau2, v, rho, s2, small, large, scheduled, b, last_effects, residual in sample(units, COUNT):
        for key, value in zip(parameters, [mu, math.sqrt(tau2), math.sqrt(v), rho, math.sqrt(s2), -small, large, scheduled]):
            parameters[key].append(value)
        share = rng.beta(n, 10)
        weights = rng.dirichlet(np.ones(n))
        for project in ["A", "B", "C", "new"]:
            if project == "new":
                base = rng.normal(mu, math.sqrt(tau2))
                effect = rng.normal(0, math.sqrt(v))
            else:
                p = names.index(project)
                base = b[p]
                effect = rng.normal(rho * last_effects[p], math.sqrt(v * (1 - rho**2)))
            for order in [1, 15]:
                if order == 15:
                    effect = rng.normal(rho * effect, math.sqrt(v * (1 - rho**2)))
                for size_class, size_effect in enumerate([-small, 0, large]):
                    if rng.random() < share:
                        noise = residual[rng.choice(n, p=weights)]
                    else:
                        noise = rng.normal(0, math.sqrt(s2))
                    log = base + effect + size_effect + noise
                    targets[f"{project}-{size_class}-{order}"].append(max(MIN_DAYS, math.exp(log) - OFFSET))

    quantiles = lambda values: [round(float(q), 4) for q in np.quantile(values, [0.15, 0.5, 0.85])]
    print(
        json.dumps(
            {
                "units": units,
                "parameters": {k: quantiles(x) for k, x in parameters.items()},
                "days": {k: quantiles(x) for k, x in targets.items()},
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
