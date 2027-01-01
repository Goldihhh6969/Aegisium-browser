(function () {
  const fakeBrands = [
    { brand: "Chromium", version: "159" },
    { brand: "Google Chrome", version: "159" },
    { brand: "Not?A_Brand", version: "99" }
  ];
  try {
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      get: () => ({
        brands: fakeBrands,
        mobile: false,
        platform: "Windows",
        getHighEntropyValues: async () => ({
          brands: fakeBrands,
          fullVersionList: fakeBrands.map((b) => ({ brand: b.brand, version: "159.0.0.0" })),
          mobile: false,
          platform: "Windows",
          platformVersion: "15.0.0",
          architecture: "x86",
          bitness: "64",
          model: "",
          uaFullVersion: "159.0.0.0"
        }),
        toJSON() { return { brands: fakeBrands, mobile: false, platform: "Windows" }; }
      })
    });
  } catch (_) {}
})();
