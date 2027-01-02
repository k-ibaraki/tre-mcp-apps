"""全体の日数の計算を、docs/calculation.md から別に書いたもの。

サーバーの実装（src/duration-estimate.ts）と突き合わせるために使う。
1 件ごとの日数と着手のペースも、同じフォルダにある別に書いた計算から選ぶ。
numpy を入れて `python3 duration_estimate.py > duration-estimate.json` で作り直す。
"""

import json
import math

import numpy as np

import duration_model
import start_rate_model

COUNT = 100_000
rng = np.random.default_rng(3)

SCENARIOS = [
    {"name": "継続案件で、時期を 2 回またぐ", "project": "A", "teamSize": 3, "targets": [1, 0, 2, 1, 1] * 5, "risks": [], "correctionFactor": None},
    {
        "name": "新規案件で、個別のリスクがある",
        "project": None,
        "teamSize": 2,
        "targets": [2, 1, 1, 0, 1, 2],
        "risks": [{"probability": 0.3, "days": [5, 10, 30]}, {"probability": 0.8, "days": [3, 3, 3]}],
        "correctionFactor": [1, 1.25, 2],
    },
    {"name": "日数の実績が無い継続案件", "project": "D", "teamSize": 1, "targets": [1, 1, 2, 0], "risks": [], "correctionFactor": [0.5, 2, 3]},
    {"name": "対象が 1 件", "project": "B", "teamSize": 1, "targets": [2], "risks": [], "correctionFactor": None},
]


def main():
    units = duration_model.make_units()
    n = len(units)
    _, _, rates, d_primes = start_rate_model.sample()
    totals = [[] for _ in SCENARIOS]
    for mu, tau2, v, rho, s2, small, large, _, b, last_effects, residual in duration_model.sample(units, COUNT):
        sizes = [-small, 0, large]
        step_sd = math.sqrt(v * (1 - rho**2))
        for found, scenario in zip(totals, SCENARIOS):
            project, targets = scenario["project"], np.array(scenario["targets"])
            size = len(targets)
            # 1 件ごとの日数
            if project in duration_model.NAMES:
                p = duration_model.NAMES.index(project)
                base, effect = b[p], rng.normal(rho * last_effects[p], step_sd)
            else:
                base, effect = rng.normal(mu, math.sqrt(tau2)), rng.normal(0, math.sqrt(v))
            effects = []
            for i in range(size):
                if i > 0 and i % 10 == 0:
                    effect = rng.normal(rho * effect, step_sd)
                effects.append(effect)
            from_records = rng.random(size) < rng.beta(n, 10)
            noise = np.where(
                from_records,
                np.asarray(residual)[rng.choice(n, size, p=rng.dirichlet(np.ones(n)))],
                rng.normal(0, math.sqrt(s2), size),
            )
            days = np.maximum(duration_model.MIN_DAYS, np.exp(base + np.array(effects) + np.array([sizes[t] for t in targets]) + noise) - duration_model.OFFSET)
            # 着手のペース
            name = project or "new"
            pace = math.exp(rates[name][rng.integers(len(rates[name]))]) * scenario["teamSize"]
            weeks = max(1, size / (pace * 7))
            pace *= math.exp(rng.normal(0, math.sqrt(math.log(1 + d_primes[name] / weeks))))
            starts = np.concatenate([[0], np.cumsum(rng.exponential(1 / pace, size - 1))])
            total = (starts + days).max()
            # 中央の両側の、どちらから選ぶかを決めてから、中央に山のある三角分布で選ぶ
            if scenario["correctionFactor"]:
                low, middle, high = scenario["correctionFactor"]
                end = low if rng.random() < 0.5 else high
                total *= middle + (end - middle) * (1 - math.sqrt(rng.random()))
            for risk in scenario["risks"]:
                low, mode, high = risk["days"]
                if rng.random() < risk["probability"]:
                    total += low if low == high else rng.triangular(low, mode, high)
            found.append(total)

    print(
        json.dumps(
            [
                {**scenario, "days": [round(float(q), 3) for q in np.quantile(found, [0.15, 0.5, 0.85])]}
                for scenario, found in zip(SCENARIOS, totals)
            ],
            indent=2,
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
