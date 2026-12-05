# Precision directional tuning (fit v2)

Goal: correct directional imbalances in the **1–5 %** range — the range that
matters for practised players — instead of only flagging 5–15 % outliers, and
let the player manage which data the estimate uses.

## Why v1 isn't enough

v1 (`fit.ts`) is deliberately conservative: a correction is applied only when
its 99 % interval excludes "no change", then at 60 % strength. A real 2 %
imbalance measured to ±2.5 % is reported as "noise" and nothing changes, so
small, real effects are thrown away. It also can't combine runs recorded with
different RawAccel settings, so every applied change restarts data collection.

## Design

1. **Hand-space pooling.** Every run records the RawAccel settings it was
   played with. RawAccel output is `O = M · R(r) · H` — the hand's movement `H`
   rotated by the rotation setting, then scaled per half-axis by
   `M = diag(S, S·LR | S·YX, S·YX·UD)`. Each flick is converted back to hand
   space (`H = R(−r) · M⁻¹ · O`, in counts), so runs from any settings are
   comparable and data keeps accumulating while tuning iterates.
2. **Run selection and recency.** Runs can be included/excluded (or deleted).
   Optional recency weighting `w = 0.5^(age / half-life)` lets old data fade
   as the player adapts to new settings.
3. **Absolute fit.** Rotation `r*` = distance-weighted circular mean of the
   angle from hand vector to target. Per half-axis multipliers `m*_h` by
   weighted least squares of `m · H_c ≈ T_c` on the rotated hand vectors,
   made **robust** with Huber IRLS (a few wild flicks can't drag it).
   Rescaled so the overall sensitivity (geometric mean of the four
   half-axis gains) stays the player's current one: rebalance only.
4. **Uncertainty** from a Bayesian bootstrap (Dirichlet × recency weights):
   standard error per half-axis and for rotation.
5. **Precision-weighted shrinkage instead of a significance gate.** The
   change from current settings, in log space, is shrunk by
   `τ² / (τ² + se²)` — the empirical-Bayes posterior mean under a prior that
   real imbalances are typically a few percent (`τ = 3 %`, rotation `τ = 2°`).
   A precisely measured 2 % is applied almost fully; the same 2 % measured
   noisily is applied only partly; pure noise yields ~nothing. Each apply is
   capped (±5 % per half-axis, ±3° rotation) so tuning converges in steps.
6. **Honest precision report.** Resolution per half-axis (`±1.96·se`), the
   effective number of flicks, and how many more flicks would resolve ±1 %.

## Assumptions and limits

- Open loop: right after a change the hand still moves as before; players
  adapt over time — that is what recency weighting is for.
- With an acceleration curve active, its speed-dependent multiplier is the
  same for every direction at a given speed, so it cancels in the
  *relative* (rebalance) fit; overall reach is not used.
- Runs whose settings weren't recorded are skipped unless the player
  confirms they were played on neutral settings.
