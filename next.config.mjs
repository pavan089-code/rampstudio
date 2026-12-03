/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    localPatterns: [
      "/birthday/**", "/marraige/**", "/meternity/**", "/model/**", "/prewed/**", "/traditional/**",
      "/found.PNG", "/rew1.jpg", "/rew2.jpg", "/rew3.jpg", "/rew4.jpg",
    ].map(pathname => ({ pathname, search: "" })),
    qualities: [75, 86, 90],
  },
};

export default nextConfig;
