"""着手のペースの計算を、docs/calculation.md から別に書いたもの。

サーバーの実装（src/start-rate-model.ts）と突き合わせるために使う。
サーバーはくり返し選び直す方法（ギブスサンプリング）で、こちらは、共通の値と
案件間の分散を格子に区切り、確率を足し合わせて答えを出す。
numpy を入れて `python3 start_rate_model.py > start-rate-model.json` で作り直す。
"""

import json
import math

import numpy as np

TEAM_SIZE = 3
TARGETS = 12
COUNT = 400_000
rng = np.random.default_rng(20270101)

PROJECTS = [
    # 件数が多く、週によるむらが大きい
    {"name": "A", "people": 4, "weeks": [[7, 3], [7, 14], [7, 6], [7, 0], [7, 9], [7, 21], [7, 5], [7, 8]], "perUnit": [1, 3, 2, 1, 6, 2]},
    # 始まりの週が 7 日に満たない
    {"name": "B", "people": 1.5, "weeks": [[4, 1], [7, 2], [7, 3], [7, 2], [7, 2]], "perUnit": [2]},
    # 1 件も終わっていない
    {"name": "C", "people": 2, "weeks": [[7, 0], [7, 0], [7, 0]], "perUnit": []},
    # 見積もる日に始まった
    {"name": "D", "people": 1, "weeks": [], "perUnit": []},
]


def prepare(project):
    units = np.array(project["perUnit"], float)
    m = len(units)
    mean = units.mean() if m else 1
    days = sum(d for d, _ in project["weeks"])
    full = np.array([c / mean for d, c in project["weeks"] if d == 7])
    w = len(full)
    if w <= 2 or full.sum() == 0:
        d_prime = 0.15
    else:
        d = max(0, (full.var(ddof=1) - full.mean()) / full.mean() ** 2)
        d_prime = (3 * 0.15 + w * d) / (3 + w)
    if m == 0:
        v_over_m = 0.5
    else:
        c = 0.5 if m == 1 else units.var(ddof=1) / mean**2
        v_over_m = (3 * 0.5 + m * c) / (3 + m) / m
    total = sum(c for _, c in project["weeks"]) / mean
    return d_prime, v_over_m, total, days


def sample():
    """件数と矛盾しない値の組を、COUNT 組選ぶ。共通の値・案件ごとのばらつき・案件ごとのペースの対数・週ごとの変動の大きさ"""
    theta = np.linspace(-25, 12, 7401)
    mu = np.linspace(-10, 6, 161)
    log_tau2 = np.linspace(math.log(0.05), math.log(400), 181)
    tau2 = np.exp(log_tau2)
    prepared = [prepare(p) for p in PROJECTS]

    # 案件ごとの、件数の確率
    likelihood = []
    for project, (d_prime, v_over_m, total, days) in zip(PROJECTS, prepared):
        if days == 0:
            likelihood.append(np.ones_like(theta))
            continue
        mean = np.exp(theta) * project["people"] * days
        # 平均 M、分散 M + M^2 * spread の負の二項分布
        spread = d_prime * 7 / days + v_over_m
        r = 1 / spread
        log = (
            math.lgamma(total + r) - math.lgamma(r) - math.lgamma(total + 1)
            - r * np.log1p(mean / r)
            + total * (np.log(mean) - np.log(r + mean))
        )
        likelihood.append(np.exp(log))

    # 共通の値と分散の組ごとに、案件のペースについて足し合わせる
    posterior = np.zeros((len(mu), len(tau2)))
    for j, t2 in enumerate(tau2):
        kernel = np.exp(-((theta[None, :] - mu[:, None]) ** 2) / (2 * t2)) / math.sqrt(2 * math.pi * t2)
        log = -((mu - math.log(0.1)) ** 2) / (2 * 1.5**2)
        # 逆ガンマ分布 (2, 1)。対数で区切っているので、分散を 1 回掛ける
        log = log - 3 * log_tau2[j] - 1 / t2 + log_tau2[j]
        for values in likelihood:
            log = log + np.log(kernel @ values * (theta[1] - theta[0]))
        posterior[:, j] = log
    posterior = np.exp(posterior - posterior.max())
    posterior /= posterior.sum()

    # 組を選び、案件のペースを選ぶ
    counts = rng.multinomial(COUNT, posterior.ravel())
    rates = {p["name"]: [] for p in PROJECTS}
    commons, sds = [], []
    for index in np.nonzero(counts)[0]:
        i, j = divmod(index, len(tau2))
        n = counts[index]
        # 格子の幅の中は一様とみなす
        commons.append(mu[i] + (rng.random(n) - 0.5) * (mu[1] - mu[0]))
        sds.append(np.exp((log_tau2[j] + (rng.random(n) - 0.5) * (log_tau2[1] - log_tau2[0])) / 2))
        normal = np.exp(-((theta - mu[i]) ** 2) / (2 * tau2[j]))
        for project, values in zip(PROJECTS, likelihood):
            cumulative = np.cumsum(normal * values)
            at = np.searchsorted(cumulative, rng.random(n) * cumulative[-1])
            rates[project["name"]].append(theta[at])
    commons, sds = np.concatenate(commons), np.concatenate(sds)
    rates = {name: np.concatenate(values) for name, values in rates.items()}

    d_primes = {p["name"]: x[0] for p, x in zip(PROJECTS, prepared)}
    rates["new"] = commons + sds * rng.standard_normal(COUNT)
    d_primes["new"] = np.mean([x[0] for x in prepared])
    return commons, sds, rates, d_primes


def main():
    commons, sds, rates, d_primes = sample()
    paces = {}
    for name, log_rate in rates.items():
        pace = np.exp(log_rate) * TEAM_SIZE
        h = np.maximum(1, TARGETS / (pace * 7))
        paces[name] = np.log(pace) + np.sqrt(np.log(1 + d_primes[name] / h)) * rng.standard_normal(COUNT)

    quantiles = lambda values: [round(float(q), 4) for q in np.quantile(values, [0.15, 0.5, 0.85])]
    print(
        json.dumps(
            {
                "teamSize": TEAM_SIZE,
                "targetCount": TARGETS,
                "projects": [
                    {
                        "name": p["name"],
                        "people": p["people"],
                        "weeks": [{"days": d, "pullRequestCount": c} for d, c in p["weeks"]],
                        "pullRequestsPerWorkUnit": p["perUnit"],
                    }
                    for p in PROJECTS
                ],
                "commonLogRate": quantiles(commons),
                "logRateSd": quantiles(sds),
                "weeklyVariation": {k: round(float(v), 6) for k, v in d_primes.items()},
                # 継続案件と新規案件の、今回のペースの対数
                "logPace": {k: quantiles(v) for k, v in paces.items()},
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
