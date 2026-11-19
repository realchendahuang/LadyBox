package exitpolicy

// datacenterASNs maps major cloud/VPS hosting and commercial transit ASNs that
// frequently trigger consumer anti-abuse challenges, card declines, or automated
// account suspension when used directly as an Anthropic consumer exit.
var datacenterASNs = map[string]string{
	"AS13335":  "Cloudflare",
	"AS14061":  "DigitalOcean",
	"AS14618":  "Amazon AWS",
	"AS16509":  "Amazon AWS",
	"AS15169":  "Google Cloud",
	"AS396982": "Google Cloud",
	"AS8075":   "Microsoft Azure",
	"AS20473":  "Constant / Vultr (Choopa)",
	"AS63949":  "Akamai / Linode",
	"AS24940":  "Hetzner Online",
	"AS213230": "Hetzner Cloud",
	"AS16276":  "OVHcloud",
	"AS31898":  "Oracle Cloud",
	"AS45102":  "Alibaba Cloud",
	"AS37963":  "Alibaba Cloud",
	"AS132203": "Tencent Cloud",
	"AS45090":  "Tencent Cloud",
	"AS136907": "Huawei Cloud",
	"AS25820":  "IT7 Networks (BandwagonHost)",
	"AS51167":  "Contabo",
	"AS40021":  "Contabo US",
	"AS35916":  "Multacom",
	"AS53667":  "FranTech / BuyVM",
	"AS36352":  "ColoCrossing / RackNerd",
	"AS60781":  "Leaseweb",
	"AS28753":  "Leaseweb",
	"AS12876":  "Scaleway",
	"AS9009":   "M247",
	"AS60068":  "Datacamp / CDN77",
	"AS212238": "Datacamp",
	"AS30633":  "Leaseweb USA",
	"AS46562":  "Performive / Total Server Solutions",
	"AS62567":  "DigitalOcean",
	"AS398101": "GoDaddy / Sucuri",
	"AS36351":  "IBM / SoftLayer",
	"AS29802":  "HVC / Equinix",
	"AS19994":  "Rackspace",
	"AS906":    "DMIT",
	"AS54574":  "DMIT",
	"AS21859":  "Zenlayer",
	"AS199524": "G-Core Labs",
	"AS40676":  "Psychz Networks",
	"AS46844":  "Sharktech",
	"AS136787": "Tefincom / NordVPN",
	"AS39351":  "31173 Services / Mullvad",
	"AS209103": "Proton AG",
	"AS62904":  "Eonix / CloudCone",
	"AS197540": "netcup",
	"AS202425": "IP Volume",
	"AS208091": "Hostinger",
	"AS47583":  "Hostinger",
	"AS62240":  "Clouvider",
	"AS49981":  "WorldStream",
	"AS30083":  "GoDaddy / HEG",
	"AS63023":  "GTHost",
	"AS396356": "Maxihost / Latitude.sh",
}

// ClassifyHostingASN returns the datacenter/cloud provider name and true when
// raw matches a known commercial cloud, VPS, or CDN hosting ASN.
func ClassifyHostingASN(raw string) (provider string, hosting bool) {
	canonical := normalizeASN(raw)
	if canonical == "" {
		return "", false
	}
	provider, hosting = datacenterASNs[canonical]
	return provider, hosting
}
