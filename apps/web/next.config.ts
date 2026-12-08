import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /*
   * WHERE THE BUILD OUTPUT GOES, OVERRIDABLE, AND THE REASON IS A REAL ONE.
   *
   * `next build` writes `.next`, which is the same directory a running `next dev` serves from — so
   * verifying a production build on a machine with the dev server up means breaking the dev server.
   * That is how a build error reached CI unseen: the one check that catches a framework rule `tsc`
   * cannot see was the one check nobody could run locally.
   *
   * `NEXT_DIST_DIR=.next-verify next build` now builds beside it instead. Unset, this is exactly
   * the default, so CI and every deployment are unaffected.
   */
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
};

export default nextConfig;
