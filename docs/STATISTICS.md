# Statistical methodology

This document describes exactly what Splitlab computes, so results can be audited and reproduced. The code lives in `src/stats` (pure functions, no dependencies) and `src/server/analysis.ts` (the SQL that feeds them).

## 1. Units, exposure and attribution

- **Unit of analysis: the user.** Every metric is first aggregated per user, then compared across variants. Analysing page views or orders as if they were independent would understate variance, because they are clustered within users.
- **Exposure-based (triggered) analysis.** A user enters the analysis when the SDK logs an exposure, which happens when the application asks for the variant. Users who never reached the experiment are excluded, which removes noise without bias, because exposure happens before treatment can act.
- **First exposure wins.** One row per (experiment, user) stores the first exposure time and variant. Users seen in more than one variant are flagged as conflicting and excluded (with a health-check warning).
- **Server-side verification.** The server recomputes each exposure's variant from the experiment seed (`variantFor`) and rejects mismatches. Forged, stale or buggy exposures cannot bias the comparison.
- **Attribution.** For a user with first exposure at time t₀, only events with `t₀ ≤ ts ≤ min(t₀ + window, analysis end)` count. The window is optional per metric.
- **Clock skew.** SDKs send `sentAt` with every batch. When `serverReceiveTime − sentAt` exceeds 10 seconds, the device clock is wrong and the batch's timestamps are shifted by that offset. Smaller offsets are mostly network transit time, which varies per batch, so they are left alone: correcting them could reorder an exposure and a conversion that happened milliseconds apart on the same device.

## 2. Metric types and estimators

For variant *v* with *n* users and per-user values *yᵢ*:

| Type | Per-user value | Estimate | Variance of the estimate |
| --- | --- | --- | --- |
| Conversion | 1 if the user fired the event, else 0 | ȳ (a rate) | s²/n |
| Mean | count of events, or sum of event values | ȳ | s²/n |
| Ratio | numerator *yᵢ* and denominator *dᵢ* | R = Σy / Σd | delta method (below) |

The sample variance is computed from sufficient statistics (n, Σy, Σy²) that SQL aggregates cheaply: `s² = (Σy² − n·ȳ²) / (n − 1)`.

**Ratio metrics** (e.g. revenue per order) use the delta method (Deng et al., 2018), because orders are not independent units:

```text
Var(R) ≈ (1/n) · [ σ_y²/μ_d² − 2·μ_y·σ_yd/μ_d³ + μ_y²·σ_d²/μ_d⁴ ]
```

**Capping (winsorization).** For mean and ratio metrics, per-user values can be capped at an absolute value or at a percentile of the **non-zero** values (e.g. the 99th percentile of purchasers). Using all users would put the percentile near zero for low-conversion metrics. Capping trades a small bias for a large variance reduction on heavy-tailed metrics such as revenue.

## 3. CUPED variance reduction

CUPED (Deng, Xu, Kohavi and Walker, 2013) uses each user's value of the same metric in the `L` days **before** their first exposure (*xᵢ*) as a covariate:

```text
θ      = Cov(x, y) / Var(x)              (pooled over all variants)
ŷ_adj  = ȳ_v − θ · (x̄_v − x̄)
Var    = [ s_y² + θ²·s_x² − 2θ·s_xy ] / n_v    (within-variant moments)
```

Randomization makes *x* independent of the treatment, so the adjusted estimate stays unbiased; the variance shrinks by roughly ρ² (the squared correlation between pre and post behaviour). The UI reports the achieved reduction per metric. In the demo data, reductions range from 5% (conversion) to 18% (engagement). CUPED is not applied to ratio metrics.

## 4. Fixed-horizon frequentist test

For treatment *T* versus control *C*, with Δ = ŷ_T − ŷ_C and V = Var_T + Var_C:

- **Test:** Welch's t-test, `t = Δ / √V`, with Welch–Satterthwaite degrees of freedom `df = V² / (Var_T²/(n_T−1) + Var_C²/(n_C−1))`. The p-value is two-sided. For large samples this is the familiar z-test.
- **Absolute interval:** `Δ ± t_{1−α/2, df} · √V`.
- **Relative lift:** `r = ŷ_T / ŷ_C − 1`, with the delta-method variance `Var(r) ≈ Var_T/ŷ_C² + ŷ_T²·Var_C/ŷ_C⁴` and interval `r ± t · √Var(r)`. The relative lift is undefined when the control mean is 0, and only absolute differences are shown then.

**Multiple variants.** With k treatment arms, α is split by Bonferroni (α/k) for both p-values (reported multiplied by k, capped at 1) and intervals (reported at 1 − α/k). Significance therefore always agrees with whether the interval excludes 0. Bonferroni is conservative, but simple and consistent between p-values and intervals.

**Secondary metrics** are corrected across variants but not across metrics. They are explanatory, never decisive; the dashboard labels them accordingly. Segment breakdowns are exploratory and say so.

## 5. Sequential testing (always valid)

Re-running a fixed-horizon test every day and stopping at the first p < α inflates false positives. Splitlab's default instead uses the **mixture sequential probability ratio test** (mSPRT; Johari, Koomen, Pekelis and Walsh, 2017), whose p-values and intervals are valid at every look.

With a normal mixing distribution N(0, τ²) over the effect, the mixture likelihood ratio for H₀: Δ = 0 is

```text
Λ = √( V / (V + τ²) ) · exp( τ²·Δ² / (2V·(V + τ²)) )
```

- **Always-valid p-value:** `p = min(1, 1/Λ)`.
- **Confidence sequence** (the set of Δ₀ not rejected): `Δ ± √( 2V(V + τ²)/τ² · [ ln(1/α) + ½·ln((V + τ²)/V) ] )`. This is the asymptotic confidence sequence of Howard, Ramdas, McAuliffe and Sekhon (2021).
- **Tuning.** τ² is set so the sequence is tightest at the planned sample size N*: `τ² = k·V(N*)`, `k = −2·ln α + ln(1 − 2·ln α)`, with `V(N*)` extrapolated as `V · n / N*`. Without a plan, N* defaults to 10,000 users per arm.
- **Bonferroni** applies as above (α/k inside both formulas).

The cost of validity is width: at N = N*, the interval is about 1.55× wider than a fixed-horizon interval for α = 0.05. The power analysis accounts for this (section 8). In exchange, a larger-than-expected effect can be called early, and nobody has to resist looking.

## 6. Bayesian read-out

With a flat prior and the Gaussian approximation (accurate for the sample sizes A/B tests use), the posterior of the effect is N(Δ, V):

- **Chance to beat control:** `Φ(Δ/√V)`, oriented by the metric's direction.
- **Expected loss (risk)** of shipping the treatment, in relative terms: `E[max(0, −δ)] = s·φ(m/s) − m·Φ(−m/s)` for δ ~ N(m, s²) on the relative lift. It is the average regression you accept if you ship and the treatment is actually worse.

When an experiment uses the Bayesian engine, a variant wins when its chance to beat control reaches the configured threshold (default 95%) after the planned sample. The Bayesian numbers are not peeking-proof, so the planned sample is still enforced. Under the frequentist engine the Bayesian numbers are not shown, to avoid mixing evidence standards.

## 7. Sample ratio mismatch (SRM)

A chi-square goodness-of-fit test compares observed users per variant with the configured weights:

```text
χ² = Σ (observed − expected)² / expected,   df = variants − 1
```

The check fires at p < 0.001 (Fabijan et al., 2019). An SRM means some process removed users unevenly: redirects, bot filtering, a variant that crashes before logging, caching, or weights or targeting changed mid-test. Effect estimates are then biased in unknown ways, so the decision engine refuses to recommend anything. In the demo, losing 35% of Safari exposures in one arm leaves that arm 5.6% short of control (51.4% / 48.6% instead of 50% / 50%), which the check detects with p ≈ 1e-6. Effects that small are invisible in the dashboard unless something tests for them.

## 8. Power analysis

For a relative MDE *m*, baseline *p* (rate) or *μ, σ* (mean), significance α (Bonferroni-adjusted for k treatments) and power 1 − β:

```text
proportions:  n = (z_α + z_β)² · [ p₁(1−p₁) + p₂(1−p₂) ] / (p₂ − p₁)²,   p₂ = p₁(1 + m)
means:        n = 2·(z_α + z_β)² · σ² / (μ·m)²
```

`z_α` is `Φ⁻¹(1 − α/2)` for fixed-horizon tests. For sequential tests it is replaced by the confidence-sequence width at N* in standard-error units, `√( 2(1+k)/k · [ ln(1/α) + ½·ln(1+k) ] )` ≈ 3.04 for α = 0.05 (versus 1.96). That makes sequential plans about 1.9× larger at 80% power. The planner shows both numbers.

The proportion formula matches statsmodels' arcsine solution within 0.1%. Duration is `total users / (daily eligible users × coverage)`, rounded up to whole weeks with a minimum of `minDays` (default 7) to average over weekly seasonality and early novelty effects. Baselines can be filled from the last 14 days of real data: the metric's value and standard deviation over a population defined as users with any activity, or users who fired a chosen event (e.g. `page_view`).

## 9. Decision rules

Evaluated in this order:

1. **No exposures** → no data (check the integration).
2. **SRM** → invalid; fix and restart.
3. **Too early** → keep running, if any of these hold:
   - fewer than `minDays` days have elapsed;
   - the planned sample is not reached and the test cannot stop early. Only sequential tests can stop early, and only when a guardrail-safe winner exists or every variant is losing.
4. **Ship** the guardrail-safe winner with the largest lift. A winner is a variant significantly better on the primary metric under the chosen engine. Variants that win on the primary metric but significantly regress a guardrail are excluded, and the reason is shown.
5. **Guardrail failure** when every winner regresses a guardrail.
6. **Keep control** when every variant is significantly worse.
7. **No difference** otherwise: the true effect is probably smaller than the planned MDE.

## 10. Validation

- `test/stats.test.ts` checks every distribution function, Welch tests (including small samples and Bonferroni), CUPED, delta-method ratios, SRM and sample sizes against SciPy 1.18 and statsmodels 0.15. The reference values are in `test/fixtures/scipy-reference.json`; tolerances are 1e-7 or tighter.
- **False-positive control.** We ran 4,000 A/A tests (10% baseline, 20 looks of 500 users per arm, α = 0.05):

  | Procedure | False positive rate |
  | --- | --- |
  | Single look at the planned sample | 4.7% |
  | Naive peeking (stop at first p < 0.05) | 24.7% |
  | Sequential testing, same 20 looks | 1.2% |

- `test/assign.test.ts` checks the MurmurHash3 implementation against the Python `mmh3` package. It also verifies uniform splits (no SRM over 200,000 users), independence between experiments, that raising coverage never reassigns users, and layer exclusivity.

## References

- Deng, A., Xu, Y., Kohavi, R., Walker, T. (2013). *Improving the Sensitivity of Online Controlled Experiments by Utilizing Pre-Experiment Data.* WSDM.
- Deng, A., Knoblich, U., Lu, J. (2018). *Applying the Delta Method in Metric Analytics.* KDD.
- Fabijan, A., et al. (2019). *Diagnosing Sample Ratio Mismatch in Online Controlled Experiments.* KDD.
- Howard, S. R., Ramdas, A., McAuliffe, J., Sekhon, J. (2021). *Time-uniform, nonparametric, nonasymptotic confidence sequences.* Annals of Statistics.
- Johari, R., Koomen, P., Pekelis, L., Walsh, D. (2017). *Peeking at A/B Tests: Why it matters, and what to do about it.* KDD.
- Kohavi, R., Tang, D., Xu, Y. (2020). *Trustworthy Online Controlled Experiments.* Cambridge University Press.
