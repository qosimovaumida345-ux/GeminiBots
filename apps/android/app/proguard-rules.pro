# Preserve annotations (required for @JavascriptInterface and runtime reflection)
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod

# Keep all WebView @JavascriptInterface bridge methods
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep companion app classes and members
-keep class uz.geminibots.companion.** { *; }

# Keep org.json classes
-keep class org.json.** { *; }

# Keep AndroidX WebKit classes
-keep class androidx.webkit.** { *; }
-dontwarn androidx.webkit.**

# Keep AndroidX CameraX classes and factory/provider metadata
-keep class androidx.camera.** { *; }
-keep interface androidx.camera.** { *; }
-dontwarn androidx.camera.**

# Keep ZXing QR encoder/decoder classes
-keep class com.google.zxing.** { *; }
-dontwarn com.google.zxing.**
