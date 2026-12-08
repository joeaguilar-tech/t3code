import Constants from "expo-constants";
import { mobileForkBrand } from "../lib/mobileProductBrand";

export { MOBILE_PRODUCT_NAME } from "../lib/mobileProductBrand";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE = mobileForkBrand
  ? require("../../../../assets/fork/j3/icon-1024.png")
  : appVariant === "development"
    ? require("../../../../assets/dev/blueprint-web-apple-touch-180.png")
    : appVariant === "preview"
      ? require("../../../../assets/nightly/nightly-web-apple-touch-180.png")
      : require("../../../../assets/prod/t3-black-web-apple-touch-180.png");
