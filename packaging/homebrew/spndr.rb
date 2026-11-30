# DRAFT. Do not tap or install this until the owner cuts a release.
# A real formula needs a tagged tarball URL and a sha256, which means a
# GitHub release. Creating that release needs the owner's credentials.
class Spndr < Formula
  desc "Local-first API key and spend-cap proxy for AI providers"
  homepage "https://github.com/ghostbytestudios/Spendgate"
  license "GPL-3.0-or-later"
  depends_on "node"

  def install
    odie "Draft formula only. Tag a release, fill in url and sha256, then install."
  end

  test do
    system "true"
  end
end
