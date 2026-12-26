// A full-screen triangle. Two passes approximate a Gaussian with sigma 5 pt.
// The intermediate surface is half size so bilinear samples cover adjacent pixels.
Texture2D page : register(t7);
SamplerState linearClamp : register(s1);
cbuffer Blur : register(b1) { float2 stepUV; float opacity; float top; };

struct Vertex {
    float4 position : SV_Position;
    float2 uv : TEXCOORD;
};

Vertex vs(uint i : SV_VertexID) {
    Vertex v;
    v.uv = float2((i << 1) & 2, i & 2);
    v.position = float4(v.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return v;
}

float4 ps(Vertex v) : SV_Target {
    const float weight[] = { .199676, .176213, .121109, .064825, .027023, .008773, .002218 };
    float3 color = page.Sample(linearClamp, v.uv).rgb * weight[0];
    [unroll] for (int i = 1; i <= 6; ++i) {
        float2 delta = i * stepUV;
        color += weight[i] * (page.Sample(linearClamp, v.uv + delta).rgb
                            + page.Sample(linearClamp, v.uv - delta).rgb);
    }
    return v.uv.y >= top ? float4(color, 1) * opacity : 0;
}
