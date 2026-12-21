fn main() {
  // NDK r27 defaults to 4 KiB. Android 15+ devices can use 16 KiB pages.
  // Apply this only to the Android shared library, never the host bindgen.
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
    println!("cargo:rustc-cdylib-link-arg=-Wl,-z,max-page-size=16384");
  }
}
